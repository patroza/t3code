//! Wayland: the box is a layer surface, so it floats centred above everything and takes the
//! keyboard without a window rule. A compositor shortcut runs `t3-quick-add toggle`.
use super::{Command, MAX_COMMAND};
use crate::{
    app::{Act, App, Input},
    core::{files, outbox::PictureData},
    ui::{self, Key, Mods, Mouse},
};
use smithay_client_toolkit::{
    compositor::{CompositorHandler, CompositorState, Region},
    data_device_manager::{
        DataDeviceManagerState, ReadPipe, WritePipe,
        data_device::{DataDevice, DataDeviceHandler},
        data_offer::{DataOfferHandler, DragOffer},
        data_source::{CopyPasteSource, DataSourceHandler},
    },
    delegate_dispatch2, delegate_registry,
    dispatch2::Dispatch2,
    output::{OutputHandler, OutputState},
    presentation_time::{PresentTime, PresentationTimeHandler, PresentationTimeState},
    reexports::{
        calloop::{
            EventLoop, LoopHandle, LoopSignal,
            channel::{self, Sender},
        },
        calloop_wayland_source::WaylandSource,
        client::{
            Connection, Proxy, QueueHandle, WEnum,
            globals::registry_queue_init,
            protocol::{
                wl_data_device::WlDataDevice, wl_data_device_manager::DndAction,
                wl_data_source::WlDataSource, wl_keyboard::WlKeyboard, wl_output,
                wl_pointer::WlPointer, wl_seat::WlSeat, wl_shm, wl_surface::WlSurface,
            },
        },
        protocols::wp::{
            cursor_shape::v1::client::wp_cursor_shape_device_v1::{Shape, WpCursorShapeDeviceV1},
            fractional_scale::v1::client::{
                wp_fractional_scale_manager_v1::WpFractionalScaleManagerV1,
                wp_fractional_scale_v1::{self, WpFractionalScaleV1},
            },
            presentation_time::client::wp_presentation_feedback,
            viewporter::client::{wp_viewport::WpViewport, wp_viewporter::WpViewporter},
        },
    },
    registry::{ProvidesRegistryState, RegistryState},
    registry_handlers,
    seat::{
        Capability, SeatHandler, SeatState,
        keyboard::{KeyEvent, KeyboardHandler, Keysym, Modifiers, RawModifiers},
        pointer::{
            PointerEvent, PointerEventKind, PointerHandler, cursor_shape::CursorShapeManager,
        },
    },
    shell::{
        WaylandSurface,
        wlr_layer::{
            Anchor, KeyboardInteractivity, Layer, LayerShell, LayerShellHandler, LayerSurface,
            LayerSurfaceConfigure,
        },
    },
    shm::{
        Shm, ShmHandler,
        slot::{Buffer, SlotPool},
    },
};
use std::{
    fs,
    io::{Read, Write},
    os::unix::{
        net::{UnixListener, UnixStream},
        process::CommandExt,
    },
    path::PathBuf,
    sync::OnceLock,
    thread,
    time::Duration,
};
use tiny_skia::Pixmap;

fn socket_path() -> PathBuf {
    match (
        std::env::var_os("T3_QUICK_ADD_HOME"),
        std::env::var_os("XDG_RUNTIME_DIR"),
    ) {
        (None, Some(runtime)) => PathBuf::from(runtime).join("t3-quick-add.sock"),
        _ => files::state_dir().join("control.sock"),
    }
}

pub fn command(command: Command) -> Result<(), String> {
    if let Ok(mut stream) = UnixStream::connect(socket_path()) {
        return stream
            .write_all(command.to_text().as_bytes())
            .map_err(|error| error.to_string());
    }
    if !command.opens() {
        return Ok(());
    }
    // Not running yet: start it, apart from the shell or compositor that called.
    let program = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut start = std::process::Command::new(program);
    start.arg("run").process_group(0);
    if let Command::Toggle { lead } | Command::Show { lead } = command {
        start.arg("--show");
        start.args(lead.iter().flat_map(|lead| ["--lead", lead]));
    }
    start.spawn().map_err(|error| error.to_string())?;
    Ok(())
}

/// Prints when each step happened, for `scripts/measure.py`.
fn trace(step: &str) {
    trace_at(step, None);
}

fn trace_at(step: &str, at: Option<u64>) {
    static ON: OnceLock<bool> = OnceLock::new();
    if *ON.get_or_init(|| std::env::var_os("T3_QUICK_ADD_TRACE").is_some()) {
        let mut now = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `now` is a valid place for the result.
        unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &raw mut now) };
        let now = (now.tv_sec * 1_000_000 + now.tv_nsec / 1000) as u64;
        eprintln!("trace {step} {}", at.unwrap_or(now));
    }
}

fn listen(input: Sender<Input>) -> Result<(), String> {
    let path = socket_path();
    if UnixStream::connect(&path).is_ok() {
        return Err("It is already running.".into());
    }
    let _ = fs::remove_file(&path);
    if let Some(dir) = path.parent().filter(|dir| *dir == files::state_dir()) {
        files::private_dir(dir).map_err(|error| error.to_string())?;
    }
    let listener = UnixListener::bind(&path).map_err(|error| error.to_string())?;
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
            let mut text = String::new();
            if stream.take(MAX_COMMAND).read_to_string(&mut text).is_ok()
                && let Some(command) = Command::parse(&text)
                && input.send(Input::Command(command)).is_err()
            {
                return;
            }
        }
    });
    Ok(())
}

/// Follows the desktop's light or dark preference. Sleeps between changes.
fn watch_theme(input: Sender<Input>) {
    use futures_lite::StreamExt;
    const PORTAL: &str = "org.freedesktop.portal.Desktop";
    const PATH: &str = "/org/freedesktop/portal/desktop";
    const SETTINGS: &str = "org.freedesktop.portal.Settings";
    const GROUP: &str = "org.freedesktop.appearance";
    const NAME: &str = "color-scheme";
    thread::spawn(move || {
        let _: zbus::Result<()> = zbus::block_on(async {
            let bus = zbus::Connection::session().await?;
            let settings = zbus::Proxy::new(&bus, PORTAL, PATH, SETTINGS).await?;
            let mut changes = settings.receive_signal("SettingChanged").await?;
            let value: zbus::OwnedVariant = settings.call("ReadOne", &(GROUP, NAME)).await?;
            let _ = input.send(Input::Dark(u32::try_from(value).is_ok_and(|v| v == 1)));
            while let Some(change) = changes.next().await {
                let body = change.body();
                let (group, name, value): (&str, &str, zbus::Variant) = body.deserialize()?;
                let dark = u32::try_from(value).is_ok_and(|v| v == 1);
                if group == GROUP && name == NAME && input.send(Input::Dark(dark)).is_err() {
                    break;
                }
            }
            Ok(())
        });
    });
}

/// Shows a system notification. A click on it opens the box.
fn tell(title: String, body: String, input: Sender<Input>) {
    use futures_lite::StreamExt;
    const NAME: &str = "org.freedesktop.Notifications";
    const PATH: &str = "/org/freedesktop/Notifications";
    thread::spawn(move || {
        let _: zbus::Result<()> = zbus::block_on(async {
            let bus = zbus::Connection::session().await?;
            let notifications = zbus::Proxy::new(&bus, NAME, PATH, NAME).await?;
            let mut signals = notifications.receive_all_signals().await?;
            let hints = std::collections::HashMap::<&str, zbus::Variant>::new();
            let actions = ["default", "Open Quick Add"];
            let icon = "dialog-information";
            let body = body.replace('&', "&amp;").replace('<', "&lt;");
            let shown = (
                "T3 Quick Add",
                0u32,
                icon,
                title,
                body,
                &actions[..],
                hints,
                -1i32,
            );
            let id: u32 = notifications.call("Notify", &shown).await?;
            while let Some(signal) = signals.next().await {
                let header = signal.header();
                match header.member().map(|member| member.as_str()) {
                    Some("ActionInvoked")
                        if signal.body().deserialize::<(u32, String)>()?.0 == id =>
                    {
                        let _ = input.send(Input::Command(Command::Show { lead: None }));
                        break;
                    }
                    Some("NotificationClosed")
                        if signal.body().deserialize::<(u32, u32)>()?.0 == id =>
                    {
                        break;
                    }
                    _ => {}
                }
            }
            Ok(())
        });
    });
}

/// Covers a whole screen, unseen, so that a click beside the box closes it. It has one pixel, which
/// the compositor stretches.
struct Backdrop {
    layer: LayerSurface,
    viewport: WpViewport,
    pixel: Option<(SlotPool, Buffer)>,
}

impl Drop for Backdrop {
    fn drop(&mut self) {
        self.viewport.destroy();
    }
}

/// The open box. Its extra objects go with the surface.
struct Shown {
    layer: LayerSurface,
    backdrops: Vec<Backdrop>,
    viewport: Option<WpViewport>,
    fractional: Option<WpFractionalScaleV1>,
    configured: bool,
}

impl Drop for Shown {
    fn drop(&mut self) {
        if let Some(fractional) = &self.fractional {
            fractional.destroy();
        }
        if let Some(viewport) = &self.viewport {
            viewport.destroy();
        }
    }
}

struct Desk {
    registry: RegistryState,
    seats: SeatState,
    outputs: OutputState,
    compositor: CompositorState,
    layers: LayerShell,
    shm: Shm,
    presentation: PresentationTimeState,
    viewporter: Option<WpViewporter>,
    fractional: Option<WpFractionalScaleManagerV1>,
    clipboard: Option<DataDeviceManagerState>,
    device: Option<DataDevice>,
    copied: Option<(CopyPasteSource, String)>,
    keyboard: Option<WlKeyboard>,
    pointer: Option<(WlPointer, Option<WpCursorShapeDeviceV1>)>,
    shapes: Option<CursorShapeManager>,
    entered: u32,
    /// The last press: when, where, and how many in quick succession.
    pressed: (u32, (f64, f64), u8),
    mods: Mods,
    serial: u32,
    connection: Connection,
    qh: QueueHandle<Desk>,
    handle: LoopHandle<'static, Desk>,
    stop: LoopSignal,
    input: Sender<Input>,
    shown: Option<Shown>,
    scale: f32,
    app: App,
}

/// `first` is carried out once the app is ready.
pub fn run(first: Option<Command>) -> Result<(), String> {
    fn text(error: impl std::fmt::Display) -> String {
        error.to_string()
    }
    let (input, inputs) = channel::channel();
    listen(input.clone())?;
    let connection =
        Connection::connect_to_env().map_err(|_| "No Wayland session was found.".to_owned())?;
    let (globals, queue) = registry_queue_init::<Desk>(&connection).map_err(text)?;
    let qh = queue.handle();
    let mut events = EventLoop::<Desk>::try_new().map_err(text)?;
    let handle = events.handle();
    WaylandSource::new(connection.clone(), queue)
        .insert(handle.clone())
        .map_err(text)?;
    handle
        .insert_source(inputs, |event, (), desk| {
            if let channel::Event::Msg(input) = event {
                desk.input(input);
            }
        })
        .map_err(text)?;
    watch_theme(input.clone());
    let app = App::start({
        let input = input.clone();
        move |event| {
            let _ = input.send(event);
        }
    })?;
    trim();
    let mut desk = Desk {
        registry: RegistryState::new(&globals),
        seats: SeatState::new(&globals, &qh),
        outputs: OutputState::new(&globals, &qh),
        compositor: CompositorState::bind(&globals, &qh).map_err(text)?,
        layers: LayerShell::bind(&globals, &qh)
            .map_err(|_| "This desktop has no wlr-layer-shell, which the box needs.".to_owned())?,
        shm: Shm::bind(&globals, &qh).map_err(text)?,
        presentation: PresentationTimeState::bind(&globals, &qh),
        viewporter: globals.bind(&qh, 1..=1, Quiet).ok(),
        fractional: globals.bind(&qh, 1..=1, Quiet).ok(),
        clipboard: DataDeviceManagerState::bind(&globals, &qh).ok(),
        device: None,
        copied: None,
        keyboard: None,
        pointer: None,
        shapes: CursorShapeManager::bind(&globals, &qh).ok(),
        entered: 0,
        pressed: (0, (0.0, 0.0), 0),
        mods: Mods::default(),
        serial: 0,
        connection,
        qh,
        handle,
        stop: events.get_signal(),
        input,
        shown: None,
        scale: 1.0,
        app,
    };
    trace("ready");
    if let Some(command) = first {
        desk.input(Input::Command(command));
    }
    events.run(None, &mut desk, |_| {}).map_err(text)?;
    let _ = fs::remove_file(socket_path());
    Ok(())
}

/// Gives memory that only the open box needs back to the system.
fn trim() {
    // SAFETY: takes no pointers and may be called at any time.
    #[cfg(target_env = "gnu")]
    unsafe {
        libc::malloc_trim(0);
    }
}

impl Desk {
    fn input(&mut self, input: Input) {
        let step = match &input {
            Input::PastedPictures(_) => "pasted",
            Input::Thumb(..) => "thumb",
            _ => "input",
        };
        let act = self.app.input(input);
        self.act(act);
        trace(step);
    }

    fn act(&mut self, act: Act) {
        match act {
            Act::Nothing => {}
            Act::Redraw => self.redraw(),
            Act::Show => self.show(),
            Act::Hide => self.hide(),
            Act::Quit => self.stop.stop(),
            Act::Copy(text) => {
                self.copy(text);
                self.redraw();
            }
            Act::Paste => self.paste(),
            Act::Tell { title, body } => tell(title, body, self.input.clone()),
        }
    }

    fn show(&mut self) {
        if self.shown.is_some() {
            return;
        }
        trace("show");
        self.app.opened();
        // Before the box, so that the box lies on top of them.
        let backdrops = self.backdrops();
        let surface = self.compositor.create_surface(&self.qh);
        let viewport = self
            .viewporter
            .as_ref()
            .map(|viewporter| viewporter.get_viewport(&surface, &self.qh, Quiet));
        let fractional = self
            .fractional
            .as_ref()
            .filter(|_| viewport.is_some())
            .map(|manager| manager.get_fractional_scale(&surface, &self.qh, Quiet));
        // Without an output the compositor takes the one in use.
        let layer = self.layers.create_layer_surface(
            &self.qh,
            surface,
            Layer::Overlay,
            Some("t3-quick-add"),
            None,
        );
        layer.set_keyboard_interactivity(KeyboardInteractivity::Exclusive);
        layer.set_exclusive_zone(-1);
        layer.set_size(ui::WIDTH, ui::MAX_HEIGHT);
        layer.commit();
        let _ = self.connection.flush();
        self.shown = Some(Shown {
            layer,
            backdrops,
            viewport,
            fractional,
            configured: false,
        });
    }

    fn backdrops(&self) -> Vec<Backdrop> {
        let Some(viewporter) = &self.viewporter else {
            return Vec::new();
        };
        let cover = |output| {
            let surface = self.compositor.create_surface(&self.qh);
            let viewport = viewporter.get_viewport(&surface, &self.qh, Quiet);
            let layer = self.layers.create_layer_surface(
                &self.qh,
                surface,
                Layer::Overlay,
                Some("t3-quick-add"),
                Some(&output),
            );
            layer.set_anchor(Anchor::all());
            layer.set_exclusive_zone(-1);
            layer.commit();
            Backdrop {
                layer,
                viewport,
                pixel: None,
            }
        };
        self.outputs.outputs().map(cover).collect()
    }

    fn hide(&mut self) {
        if self.shown.take().is_some() {
            let _ = self.connection.flush();
            trace("hidden");
            self.app.closed();
            trim();
        }
    }

    fn redraw(&mut self) {
        let Some(shown) = self.shown.as_ref().filter(|shown| shown.configured) else {
            return;
        };
        let surface = shown.layer.wl_surface();
        self.app.ui.set_scale(self.scale);
        let pixels = |size: u32| (size as f32 * self.scale).round() as u32;
        let (width, height) = (pixels(ui::WIDTH), pixels(ui::MAX_HEIGHT));
        let Some(mut pixmap) = Pixmap::new(width, height) else {
            return;
        };
        self.app.ui.draw(&mut pixmap);
        // A pool per frame costs little next to drawing, and nothing stays while hidden.
        let Ok(mut pool) = SlotPool::new((width * height * 4) as usize, &self.shm) else {
            return;
        };
        let (w, h) = (width as i32, height as i32);
        let Ok((buffer, canvas)) = pool.create_buffer(w, h, w * 4, wl_shm::Format::Argb8888) else {
            return;
        };
        let drawn = pixmap.data().as_chunks::<4>().0;
        for (to, from) in canvas.as_chunks_mut::<4>().0.iter_mut().zip(drawn) {
            *to = [from[2], from[1], from[0], from[3]];
        }
        if let Some(viewport) = &shown.viewport {
            viewport.set_destination(ui::WIDTH as i32, ui::MAX_HEIGHT as i32);
        }
        if let Ok(region) = Region::new(&self.compositor) {
            region.add(0, 0, ui::WIDTH as i32, self.app.ui.height() as i32);
            surface.set_input_region(Some(region.wl_region()));
        }
        surface.damage_buffer(0, 0, w, h);
        if buffer.attach_to(surface).is_ok() {
            shown.layer.commit();
        }
        let _ = self.connection.flush();
    }

    fn paste(&mut self) {
        trace("paste");
        let device = self.device.as_ref();
        let Some(offer) = device.and_then(|device| device.data().selection_offer()) else {
            return;
        };
        let types = offer.with_mime_types(<[String]>::to_vec);
        let open = |names: &[&str]| {
            let kind = names.iter().find(|name| types.iter().any(|t| t == *name))?;
            let pipe = offer.receive((*kind).to_owned()).ok()?;
            Some(((*kind).to_owned(), pipe))
        };
        let files = open(&["text/uri-list"]);
        let text = open(&["text/plain;charset=utf-8", "UTF8_STRING", "text/plain"]);
        let picture = open(&[
            "image/png",
            "image/jpeg",
            "image/webp",
            "image/gif",
            "image/bmp",
        ]);
        // The pipes only fill once the other app has heard of them.
        let _ = self.connection.flush();
        let input = self.input.clone();
        thread::spawn(move || {
            if let Some(pasted) = read_paste(files, text, picture) {
                let _ = input.send(pasted);
            }
        });
    }

    fn copy(&mut self, text: String) {
        let (Some(clipboard), Some(device)) = (&self.clipboard, &self.device) else {
            return;
        };
        let kinds = ["text/plain;charset=utf-8", "UTF8_STRING", "text/plain"];
        let source = clipboard.create_copy_paste_source(&self.qh, kinds);
        source.set_selection(device, self.serial);
        self.copied = Some((source, text));
    }

    fn key(&mut self, event: &KeyEvent) {
        let key = match event.keysym {
            Keysym::Return | Keysym::KP_Enter => Key::Enter,
            Keysym::Escape => Key::Escape,
            Keysym::Tab | Keysym::ISO_Left_Tab => Key::Tab,
            Keysym::BackSpace => Key::Backspace,
            Keysym::Delete => Key::Delete,
            Keysym::Left => Key::Left,
            Keysym::Right => Key::Right,
            Keysym::Up => Key::Up,
            Keysym::Down => Key::Down,
            Keysym::Home => Key::Home,
            Keysym::End => Key::End,
            // With Ctrl the text is a control character, so take the key's own letter.
            letter if self.mods.ctrl && !self.mods.alt => match letter.key_char() {
                Some(letter) => Key::Text(letter.into()),
                None => return,
            },
            _ => match &event.utf8 {
                Some(text) => Key::Text(text.clone()),
                None => return,
            },
        };
        let act = self.app.key(key, self.mods);
        self.act(act);
    }
}

type Offered = Option<(String, ReadPipe)>;

/// Reads what the other app put on the clipboard. It may take its time, so never on the UI thread.
fn read_paste(files: Offered, text: Offered, picture: Offered) -> Option<Input> {
    let read = |offered: Offered| {
        let (kind, mut pipe) = offered?;
        let mut bytes = Vec::new();
        pipe.read_to_end(&mut bytes).ok()?;
        (!bytes.is_empty()).then_some((kind, bytes))
    };
    let as_text = |(_, bytes): (String, Vec<u8>)| String::from_utf8_lossy(&bytes).into_owned();
    let files = read(files).map(as_text).map(|list| picture_files(&list));
    if let Some(files) = files.filter(|files| !files.is_empty()) {
        return Some(Input::PastedPictures(files));
    }
    let text = read(text).map(as_text);
    if ui::picture::is_meant(text.as_deref())
        && let Some((mime, bytes)) = read(picture)
    {
        return Some(Input::PastedPictures(vec![PictureData { mime, bytes }]));
    }
    text.map(Input::PastedText)
}

fn picture_files(list: &str) -> Vec<PictureData> {
    list.lines()
        .filter_map(|line| url::Url::parse(line.trim()).ok()?.to_file_path().ok())
        .filter_map(|path| ui::picture::from_file(&path))
        .collect()
}

impl LayerShellHandler for Desk {
    fn closed(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &LayerSurface) {
        self.hide();
    }

    fn configure(
        &mut self,
        _: &Connection,
        qh: &QueueHandle<Self>,
        layer: &LayerSurface,
        configure: LayerSurfaceConfigure,
        _: u32,
    ) {
        let mut backdrops = self.shown.iter_mut().flat_map(|shown| &mut shown.backdrops);
        if let Some(backdrop) = backdrops.find(|backdrop| backdrop.layer == *layer) {
            let (width, height) = configure.new_size;
            backdrop
                .viewport
                .set_destination(width as i32, height as i32);
            if backdrop.pixel.is_none()
                && let Ok(mut pool) = SlotPool::new(4, &self.shm)
                && let Ok((buffer, pixel)) = pool.create_buffer(1, 1, 4, wl_shm::Format::Argb8888)
            {
                pixel.fill(0);
                let _ = buffer.attach_to(layer.wl_surface());
                backdrop.pixel = Some((pool, buffer));
            }
            layer.commit();
            return;
        }
        let Some(shown) = self.shown.as_mut().filter(|shown| shown.layer == *layer) else {
            return;
        };
        // The box keeps its size, so later ones bring nothing to draw.
        if std::mem::replace(&mut shown.configured, true) {
            return;
        }
        let _ = self.presentation.feedback(layer.wl_surface(), qh);
        self.redraw();
        trace("drawn");
    }
}

impl KeyboardHandler for Desk {
    fn enter(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlKeyboard,
        _: &WlSurface,
        serial: u32,
        _: &[u32],
        _: &[Keysym],
    ) {
        self.serial = serial;
        trace("focused");
    }

    fn leave(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlKeyboard,
        _: &WlSurface,
        _: u32,
    ) {
        self.mods = Mods::default();
    }

    fn press_key(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlKeyboard,
        serial: u32,
        event: KeyEvent,
    ) {
        self.serial = serial;
        self.key(&event);
    }

    fn repeat_key(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlKeyboard,
        _: u32,
        event: KeyEvent,
    ) {
        self.key(&event);
    }

    fn release_key(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlKeyboard,
        _: u32,
        _: KeyEvent,
    ) {
    }

    fn update_modifiers(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlKeyboard,
        _: u32,
        modifiers: Modifiers,
        _: RawModifiers,
        _: u32,
    ) {
        self.mods = Mods {
            ctrl: modifiers.ctrl,
            shift: modifiers.shift,
            alt: modifiers.alt,
        };
    }
}

impl PointerHandler for Desk {
    fn pointer_frame(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlPointer,
        events: &[PointerEvent],
    ) {
        const LEFT: u32 = 0x110;
        for event in events {
            let Some(shown) = &self.shown else {
                return;
            };
            let on_box = event.surface == *shown.layer.wl_surface();
            let (x, y) = (event.position.0 as f32, event.position.1 as f32);
            let mouse = match event.kind {
                PointerEventKind::Enter { serial } => {
                    self.entered = serial;
                    Mouse::Move { x, y }
                }
                PointerEventKind::Motion { .. } => Mouse::Move { x, y },
                PointerEventKind::Press { .. } if !on_box => {
                    self.hide();
                    return;
                }
                PointerEventKind::Press { time, button, .. } if button == LEFT => {
                    let (before, at, count) = self.pressed;
                    let near = (event.position.0 - at.0).abs() + (event.position.1 - at.1).abs();
                    let again = time.wrapping_sub(before) < 400 && near < 6.0;
                    let count = if again { count % 3 + 1 } else { 1 };
                    self.pressed = (time, event.position, count);
                    Mouse::Press { x, y, count }
                }
                PointerEventKind::Release { button, .. } if button == LEFT => Mouse::Release,
                PointerEventKind::Axis { vertical, .. } => Mouse::Scroll {
                    lines: vertical.absolute as f32 / 10.0,
                },
                _ => continue,
            };
            if matches!(mouse, Mouse::Move { .. })
                && let Some((_, Some(shape))) = &self.pointer
            {
                let text = on_box && self.app.ui.is_text(x, y);
                shape.set_shape(
                    self.entered,
                    if text { Shape::Text } else { Shape::Default },
                );
            }
            let act = self.app.mouse(mouse);
            self.act(act);
        }
    }
}

impl SeatHandler for Desk {
    fn seat_state(&mut self) -> &mut SeatState {
        &mut self.seats
    }

    fn new_seat(&mut self, _: &Connection, _: &QueueHandle<Self>, _: WlSeat) {}

    fn new_capability(
        &mut self,
        _: &Connection,
        qh: &QueueHandle<Self>,
        seat: WlSeat,
        capability: Capability,
    ) {
        if capability == Capability::Pointer && self.pointer.is_none() {
            self.pointer = self.seats.get_pointer(qh, &seat).ok().map(|pointer| {
                let shapes = self.shapes.as_ref();
                let shape = shapes.map(|shapes| shapes.get_shape_device(&pointer, qh));
                (pointer, shape)
            });
        }
        if capability != Capability::Keyboard || self.keyboard.is_some() {
            return;
        }
        let repeat = Box::new(|desk: &mut Desk, _: &WlKeyboard, event: KeyEvent| desk.key(&event));
        self.keyboard = self
            .seats
            .get_keyboard_with_repeat(qh, &seat, None, self.handle.clone(), repeat)
            .ok();
        let clipboard = self.clipboard.as_ref();
        self.device = clipboard.map(|clipboard| clipboard.get_data_device(qh, &seat));
    }

    fn remove_capability(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: WlSeat,
        capability: Capability,
    ) {
        if capability == Capability::Pointer
            && let Some((pointer, shape)) = self.pointer.take()
        {
            if let Some(shape) = shape {
                shape.destroy();
            }
            pointer.release();
        }
        if capability == Capability::Keyboard
            && let Some(keyboard) = self.keyboard.take()
        {
            keyboard.release();
        }
    }

    fn remove_seat(&mut self, _: &Connection, _: &QueueHandle<Self>, _: WlSeat) {}
}

impl DataSourceHandler for Desk {
    fn accept_mime(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlDataSource,
        _: Option<String>,
    ) {
    }

    fn send_request(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        source: &WlDataSource,
        _: String,
        mut pipe: WritePipe,
    ) {
        if let Some((own, text)) = &self.copied
            && own.inner() == source
        {
            let text = text.clone();
            thread::spawn(move || pipe.write_all(text.as_bytes()));
        }
    }

    fn cancelled(&mut self, _: &Connection, _: &QueueHandle<Self>, source: &WlDataSource) {
        self.copied.take_if(|(own, _)| own.inner() == source);
    }

    fn dnd_dropped(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataSource) {}

    fn dnd_finished(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataSource) {}

    fn action(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataSource, _: DndAction) {}
}

impl DataDeviceHandler for Desk {
    fn enter(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlDataDevice,
        _: f64,
        _: f64,
        _: &WlSurface,
    ) {
    }

    fn leave(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataDevice) {}

    fn motion(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataDevice, _: f64, _: f64) {}

    fn selection(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataDevice) {}

    fn drop_performed(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataDevice) {}
}

impl DataOfferHandler for Desk {
    fn source_actions(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &mut DragOffer,
        _: DndAction,
    ) {
    }

    fn selected_action(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &mut DragOffer,
        _: DndAction,
    ) {
    }
}

impl CompositorHandler for Desk {
    fn scale_factor_changed(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        surface: &WlSurface,
        factor: i32,
    ) {
        let Some(shown) = self.shown.as_ref().filter(|s| s.fractional.is_none()) else {
            return;
        };
        if shown.viewport.is_none() {
            surface.set_buffer_scale(factor);
        }
        self.scale = factor as f32;
        self.redraw();
    }

    fn transform_changed(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlSurface,
        _: wl_output::Transform,
    ) {
    }

    fn frame(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlSurface, _: u32) {}

    fn surface_enter(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlSurface,
        _: &wl_output::WlOutput,
    ) {
    }

    fn surface_leave(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlSurface,
        _: &wl_output::WlOutput,
    ) {
    }
}

impl PresentationTimeHandler for Desk {
    fn presentation_time_state(&mut self) -> &mut PresentationTimeState {
        &mut self.presentation
    }

    fn presented(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &wp_presentation_feedback::WpPresentationFeedback,
        _: &WlSurface,
        _: Vec<wl_output::WlOutput>,
        time: PresentTime,
        _: u32,
        _: u64,
        _: WEnum<wp_presentation_feedback::Kind>,
    ) {
        let at = time.tv_sec * 1_000_000 + u64::from(time.tv_nsec) / 1000;
        trace_at("visible", Some(at));
    }

    fn discarded(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &wp_presentation_feedback::WpPresentationFeedback,
        _: &WlSurface,
    ) {
        trace("discarded");
    }
}

/// Data for objects that need none.
struct Quiet;

macro_rules! quiet {
    ($($object:ty),*) => {$(
        impl Dispatch2<$object, Desk> for Quiet {
            fn event(
                &self,
                _: &mut Desk,
                _: &$object,
                _: <$object as Proxy>::Event,
                _: &Connection,
                _: &QueueHandle<Desk>,
            ) {
            }
        }
    )*};
}
quiet!(WpViewporter, WpViewport, WpFractionalScaleManagerV1);

impl Dispatch2<WpFractionalScaleV1, Desk> for Quiet {
    fn event(
        &self,
        desk: &mut Desk,
        _: &WpFractionalScaleV1,
        event: wp_fractional_scale_v1::Event,
        _: &Connection,
        _: &QueueHandle<Desk>,
    ) {
        if let wp_fractional_scale_v1::Event::PreferredScale { scale } = event {
            let scale = scale as f32 / 120.0;
            if scale != desk.scale {
                desk.scale = scale;
                desk.redraw();
            }
        }
    }
}

impl OutputHandler for Desk {
    fn output_state(&mut self) -> &mut OutputState {
        &mut self.outputs
    }

    fn new_output(&mut self, _: &Connection, _: &QueueHandle<Self>, _: wl_output::WlOutput) {}

    fn update_output(&mut self, _: &Connection, _: &QueueHandle<Self>, _: wl_output::WlOutput) {}

    fn output_destroyed(&mut self, _: &Connection, _: &QueueHandle<Self>, _: wl_output::WlOutput) {}
}

impl ShmHandler for Desk {
    fn shm_state(&mut self) -> &mut Shm {
        &mut self.shm
    }
}

impl ProvidesRegistryState for Desk {
    fn registry(&mut self) -> &mut RegistryState {
        &mut self.registry
    }
    registry_handlers![OutputState, SeatState];
}

delegate_registry!(Desk);
delegate_dispatch2!(Desk);
