//! Windows: a hidden window that a global shortcut shows, and an icon in the notification area.
use super::{Command, MAX_COMMAND};
use crate::{
    app::{Act, App, Input},
    core::{files, outbox::PictureData},
    ui::{self, Key, Mods, Mouse},
};
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState, hotkey::HotKey};
use image::{ExtendedColorType, ImageEncoder, codecs::png};
use interprocess::local_socket::{GenericNamespaced, ListenerOptions, Name, Stream, prelude::*};
use serde::Deserialize;
use softbuffer::{Context, Surface};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{Read, Write},
    num::NonZeroU32,
    process::Command as Process,
    rc::Rc,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};
use tauri_winrt_notification::Toast;
use tiny_skia::Pixmap;
use tray_icon::{
    Icon, TrayIcon, TrayIconBuilder, TrayIconEvent,
    menu::{CheckMenuItem, Menu, MenuEvent, MenuItem},
};
use windows_sys::Win32::{
    Foundation::HWND,
    Graphics::Gdi::{MONITOR_DEFAULTTOPRIMARY, MonitorFromWindow},
    System::Console::{ATTACH_PARENT_PROCESS, AttachConsole},
    UI::WindowsAndMessaging::{GetForegroundWindow, SetForegroundWindow},
};
use winit::{
    application::ApplicationHandler,
    dpi::{LogicalSize, PhysicalPosition, PhysicalSize},
    event::{ElementState, Ime, MouseButton, MouseScrollDelta, WindowEvent},
    event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy, OwnedDisplayHandle},
    keyboard::{Key as Pressed, NamedKey},
    platform::windows::{CornerPreference, MonitorHandleExtWindows, WindowAttributesExtWindows},
    window::{CursorIcon, Theme, Window, WindowId, WindowLevel},
};

const DEFAULT_SHORTCUT: &str = "ctrl+alt+KeyK";
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_NAME: &str = "T3 Quick Add";

fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn pipe_name() -> Result<Name<'static>, String> {
    let user = std::env::var("USERNAME").unwrap_or_default();
    format!("t3-quick-add-{user}")
        .to_ns_name::<GenericNamespaced>()
        .map_err(text)
}

pub fn command(command: Command) -> Result<(), String> {
    if let Ok(mut stream) = Stream::connect(pipe_name()?) {
        return stream.write_all(command.to_text().as_bytes()).map_err(text);
    }
    if command.opens() {
        run(Some(command))
    } else {
        Ok(())
    }
}

#[derive(Default, Deserialize)]
struct Settings {
    shortcut: Option<String>,
    /// More shortcuts, each for one lead: the shortcut, then the lead's id or name.
    #[serde(default)]
    leads: BTreeMap<String, String>,
}

fn settings() -> Result<Settings, String> {
    match fs::read(files::state_dir().join("settings.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|error| format!("settings.json cannot be read: {error}")),
        Err(_) => Ok(Settings::default()),
    }
}

/// Every shortcut that works, and what is wrong with the others.
#[derive(Default)]
struct Shortcuts {
    main: Option<HotKey>,
    for_leads: HashMap<u32, String>,
    problems: Vec<String>,
}

fn register_shortcuts(manager: &GlobalHotKeyManager) -> Shortcuts {
    let mut done = Shortcuts::default();
    let settings = settings().unwrap_or_else(|problem| {
        done.problems.push(problem);
        Settings::default()
    });
    let mut register = |keys: &str| {
        let result = keys.parse::<HotKey>().map_err(text).and_then(|key| {
            manager.register(key).map_err(text)?;
            Ok(key)
        });
        result
            .map_err(|error| done.problems.push(format!("{keys}: {error}")))
            .ok()
    };
    let main = register(settings.shortcut.as_deref().unwrap_or(DEFAULT_SHORTCUT));
    for (keys, lead) in settings.leads {
        if let Some(key) = register(&keys) {
            done.for_leads.insert(key.id(), lead);
        }
    }
    done.main = main;
    done
}

/// Lets a command print into the terminal it was typed in, which a windowed app does not get.
pub fn attach_terminal() {
    // SAFETY: takes no pointers and fails harmlessly when there is no terminal.
    unsafe { AttachConsole(ATTACH_PARENT_PROCESS) };
}

/// `reg.exe` ships with Windows and needs no unsafe code. Without a window of its own.
fn registry(args: &[&str]) -> bool {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let done = Process::new("reg")
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    done.is_ok_and(|output| output.status.success())
}

const APP_ID: &str = "T3.QuickAdd";

/// Windows shows notifications only for apps it knows by an id and a name.
fn register_notifications() {
    let key = format!(r"HKCU\Software\Classes\AppUserModelId\{APP_ID}");
    registry(&[
        "add",
        &key,
        "/v",
        "DisplayName",
        "/t",
        "REG_SZ",
        "/d",
        RUN_NAME,
        "/f",
    ]);
}

/// Shows a system notification. A click on it opens the box.
fn tell(title: String, body: String, wake: EventLoopProxy<Wake>) {
    thread::spawn(move || {
        let _ = Toast::new(APP_ID)
            .title(&title)
            .text1(&body)
            .on_activated(move |_| {
                let _ = wake.send_event(Wake::Input(Input::Command(Command::Show { lead: None })));
                Ok(())
            })
            .show();
    });
}

fn starts_with_windows() -> bool {
    registry(&["query", RUN_KEY, "/v", RUN_NAME])
}

fn set_start_with_windows(on: bool) -> bool {
    if !on {
        return registry(&["delete", RUN_KEY, "/v", RUN_NAME, "/f"]);
    }
    let Ok(program) = std::env::current_exe() else {
        return false;
    };
    let program = format!("\"{}\"", program.display());
    registry(&[
        "add", RUN_KEY, "/v", RUN_NAME, "/t", "REG_SZ", "/d", &program, "/f",
    ])
}

/// The tray library draws no icon itself, so this is a plain rounded square with an arrow's colour.
fn icon() -> Result<Icon, String> {
    const SIZE: u32 = 32;
    let mut pixels = Vec::with_capacity((SIZE * SIZE * 4) as usize);
    for y in 0..SIZE {
        for x in 0..SIZE {
            let edge = |at: u32| at.min(SIZE - 1 - at);
            let inside = edge(x) + edge(y) > 5;
            let bar = (9..12).contains(&y) && (8..24).contains(&x);
            let stem = (9..24).contains(&y) && (14..18).contains(&x);
            pixels.extend(match (inside, bar || stem) {
                (false, _) => [0; 4],
                (true, true) => [255; 4],
                (true, false) => [66, 84, 214, 255],
            });
        }
    }
    Icon::from_rgba(pixels, SIZE, SIZE).map_err(text)
}

struct Tray {
    _icon: TrayIcon,
    open: MenuItem,
    autostart: CheckMenuItem,
    quit: MenuItem,
}

fn tray(main: Option<HotKey>, problems: &[String]) -> Result<Tray, String> {
    let open = MenuItem::new("Open", true, None);
    let autostart = CheckMenuItem::new("Start with Windows", true, starts_with_windows(), None);
    let quit = MenuItem::new("Quit", true, None);
    let menu = Menu::with_items(&[&open, &autostart, &quit]).map_err(text)?;
    let mut tooltip = match main {
        Some(main) => format!("T3 Quick Add ({main})"),
        None => "T3 Quick Add".to_owned(),
    };
    for problem in problems {
        tooltip += &format!("\nDoes not work: {problem}");
    }
    let icon = TrayIconBuilder::new()
        .with_icon(icon()?)
        .with_tooltip(tooltip)
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .build()
        .map_err(text)?;
    Ok(Tray {
        _icon: icon,
        open,
        autostart,
        quit,
    })
}

enum Wake {
    Input(Input),
    /// Pressed, with the lead it is for.
    Shortcut(Option<String>),
    Menu(MenuEvent),
}

struct Desk {
    app: App,
    wake: EventLoopProxy<Wake>,
    window: Option<Rc<Window>>,
    surface: Option<Surface<OwnedDisplayHandle, Rc<Window>>>,
    /// Has to live as long as the shortcut should work.
    _shortcuts: GlobalHotKeyManager,
    tray: Tray,
    mods: Mods,
    pointer: (f32, f32),
    /// The last press: when, where, and how many in quick succession.
    pressed: Option<(Instant, (f32, f32), u8)>,
    shown: bool,
    /// The window that gets the keyboard back.
    before: HWND,
    first: Option<Command>,
    failed: Option<String>,
}

/// `first` is carried out once the app is ready.
pub fn run(first: Option<Command>) -> Result<(), String> {
    let events = EventLoop::<Wake>::with_user_event().build().map_err(text)?;
    events.set_control_flow(ControlFlow::Wait);
    let wake = events.create_proxy();
    let listener = ListenerOptions::new()
        .name(pipe_name()?)
        .create_sync()
        .map_err(|_| "It is already running.".to_owned())?;
    thread::spawn({
        let wake = wake.clone();
        move || {
            for stream in listener.incoming().flatten() {
                let mut text = String::new();
                if stream.take(MAX_COMMAND).read_to_string(&mut text).is_ok()
                    && let Some(command) = Command::parse(&text)
                {
                    let _ = wake.send_event(Wake::Input(Input::Command(command)));
                }
            }
        }
    });

    let shortcuts = GlobalHotKeyManager::new().map_err(text)?;
    let Shortcuts {
        main,
        for_leads,
        problems,
    } = register_shortcuts(&shortcuts);
    GlobalHotKeyEvent::set_event_handler(Some({
        let wake = wake.clone();
        move |event: GlobalHotKeyEvent| {
            if event.state == HotKeyState::Pressed {
                let lead = for_leads.get(&event.id).cloned();
                let _ = wake.send_event(Wake::Shortcut(lead));
            }
        }
    }));
    MenuEvent::set_event_handler(Some(Arc::new({
        let wake = wake.clone();
        move |event| {
            let _ = wake.send_event(Wake::Menu(event));
        }
    })));
    TrayIconEvent::set_event_handler(Some({
        let wake = wake.clone();
        move |event| {
            if let TrayIconEvent::DoubleClick { .. } = event {
                let _ = wake.send_event(Wake::Input(Input::Command(Command::Show { lead: None })));
            }
        }
    }));
    thread::spawn(register_notifications);
    let tray = tray(main, &problems)?;
    let app = App::start({
        let wake = wake.clone();
        move |input| {
            let _ = wake.send_event(Wake::Input(input));
        }
    })?;
    let mut desk = Desk {
        app,
        wake,
        window: None,
        surface: None,
        _shortcuts: shortcuts,
        tray,
        mods: Mods::default(),
        pointer: (0.0, 0.0),
        pressed: None,
        shown: false,
        before: std::ptr::null_mut(),
        first,
        failed: None,
    };
    events.run_app(&mut desk).map_err(text)?;
    desk.failed.map_or(Ok(()), Err)
}

impl Desk {
    fn build(&mut self, events: &ActiveEventLoop) -> Result<(), String> {
        let attributes = Window::default_attributes()
            .with_title("T3 Quick Add")
            .with_visible(false)
            .with_decorations(false)
            .with_resizable(false)
            .with_inner_size(LogicalSize::new(ui::WIDTH, self.app.ui.height()))
            .with_window_level(WindowLevel::AlwaysOnTop)
            .with_skip_taskbar(true)
            .with_undecorated_shadow(true)
            .with_corner_preference(CornerPreference::Round);
        let window = Rc::new(events.create_window(attributes).map_err(text)?);
        window.set_ime_allowed(true);
        self.app.ui.dark = window.theme() != Some(Theme::Light);
        let context = Context::new(events.owned_display_handle()).map_err(text)?;
        self.surface = Some(Surface::new(&context, window.clone()).map_err(text)?);
        self.window = Some(window);
        Ok(())
    }

    fn act(&mut self, act: Act, events: &ActiveEventLoop) {
        match act {
            Act::Nothing => {}
            Act::Redraw => self.redraw(),
            Act::Show => self.show(),
            Act::Hide => self.hide(true),
            Act::Quit => events.exit(),
            Act::Copy(copied) => {
                if let Ok(mut clipboard) = arboard::Clipboard::new() {
                    let _ = clipboard.set_text(copied);
                }
                self.redraw();
            }
            Act::Tell { title, body } => tell(title, body, self.wake.clone()),
            Act::Paste => {
                let wake = self.wake.clone();
                thread::spawn(move || {
                    if let Some(input) = read_clipboard() {
                        let _ = wake.send_event(Wake::Input(input));
                    }
                });
            }
        }
    }

    fn show(&mut self) {
        let Some(window) = self.window.clone().filter(|_| !self.shown) else {
            return;
        };
        // SAFETY: takes no pointers.
        self.before = unsafe { GetForegroundWindow() };
        self.shown = true;
        self.app.opened();
        self.place(&window);
        self.redraw();
        window.set_visible(true);
        // A hidden window keeps no pixels, so they are drawn again now that it is there.
        self.redraw();
        window.focus_window();
    }

    /// Centred on the screen the user works on, which is the one with the window in front.
    fn place(&self, window: &Window) {
        // SAFETY: falls back to the main screen when the window is gone or there is none.
        let front = unsafe { MonitorFromWindow(self.before, MONITOR_DEFAULTTOPRIMARY) };
        let Some(screen) = window
            .available_monitors()
            .find(|screen| screen.hmonitor() == front as isize)
            .or_else(|| window.primary_monitor())
        else {
            return;
        };
        let (area, at, scale) = (screen.size(), screen.position(), screen.scale_factor());
        let width = (f64::from(ui::WIDTH) * scale) as i32;
        let height = (f64::from(ui::MAX_HEIGHT) * scale) as i32;
        window.set_outer_position(PhysicalPosition::new(
            at.x + (area.width as i32 - width) / 2,
            at.y + (area.height as i32 - height) / 2,
        ));
    }

    fn hide(&mut self, give_back_focus: bool) {
        if !std::mem::replace(&mut self.shown, false) {
            return;
        }
        if give_back_focus && !self.before.is_null() {
            // SAFETY: a window that is gone by now only makes this fail.
            unsafe { SetForegroundWindow(self.before) };
        }
        if let Some(window) = &self.window {
            window.set_visible(false);
        }
        self.app.closed();
        self.mods = Mods::default();
    }

    fn redraw(&mut self) {
        let (Some(window), Some(surface)) = (&self.window, &mut self.surface) else {
            return;
        };
        if !self.shown {
            return;
        }
        let scale = window.scale_factor() as f32;
        self.app.ui.set_scale(scale);
        let pixels = |size: u32| ((size as f32 * scale).round() as u32).max(1);
        let size = PhysicalSize::new(pixels(ui::WIDTH), pixels(self.app.ui.height()));
        if window.inner_size() != size {
            let _ = window.request_inner_size(size);
        }
        let (Some(mut pixmap), Some(width), Some(height)) = (
            Pixmap::new(size.width, size.height),
            NonZeroU32::new(size.width),
            NonZeroU32::new(size.height),
        ) else {
            return;
        };
        self.app.ui.draw(&mut pixmap);
        if surface.resize(width, height).is_err() {
            return;
        }
        let Ok(mut buffer) = surface.buffer_mut() else {
            return;
        };
        for (to, from) in buffer.iter_mut().zip(pixmap.data().as_chunks::<4>().0) {
            *to = u32::from_be_bytes([0, from[0], from[1], from[2]]);
        }
        let _ = buffer.present();
    }
}

fn read_clipboard() -> Option<Input> {
    let mut clipboard = arboard::Clipboard::new().ok()?;
    if let Ok(files) = clipboard.get().file_list() {
        let pictures: Vec<_> = files
            .iter()
            .filter_map(|path| ui::picture::from_file(path))
            .collect();
        if !pictures.is_empty() {
            return Some(Input::PastedPictures(pictures));
        }
    }
    let words = clipboard.get_text().ok();
    if ui::picture::is_meant(words.as_deref())
        && let Ok(image) = clipboard.get_image()
    {
        let mut bytes = Vec::new();
        let (width, height) = (image.width as u32, image.height as u32);
        // Fast settings: a screenshot takes a tenth of the time and is a little larger.
        png::PngEncoder::new_with_quality(
            &mut bytes,
            png::CompressionType::Fast,
            png::FilterType::Sub,
        )
        .write_image(&image.bytes, width, height, ExtendedColorType::Rgba8)
        .ok()?;
        let mime = "image/png".into();
        return Some(Input::PastedPictures(vec![PictureData { mime, bytes }]));
    }
    words.map(Input::PastedText)
}

impl ApplicationHandler<Wake> for Desk {
    fn resumed(&mut self, events: &ActiveEventLoop) {
        if self.window.is_some() {
            return;
        }
        if let Err(reason) = self.build(events) {
            self.failed = Some(reason);
            events.exit();
        } else if let Some(command) = self.first.take() {
            self.user_event(events, Wake::Input(Input::Command(command)));
        }
    }

    fn user_event(&mut self, events: &ActiveEventLoop, wake: Wake) {
        let input = match wake {
            Wake::Input(input) => input,
            Wake::Shortcut(lead) => Input::Command(Command::Toggle { lead }),
            Wake::Menu(event) if event.id == *self.tray.open.id() => {
                Input::Command(Command::Show { lead: None })
            }
            Wake::Menu(event) if event.id == *self.tray.quit.id() => Input::Command(Command::Quit),
            Wake::Menu(event) => {
                // The click has already moved the tick, so put it back when the change failed.
                if event.id == *self.tray.autostart.id()
                    && !set_start_with_windows(self.tray.autostart.is_checked())
                {
                    self.tray.autostart.set_checked(starts_with_windows());
                }
                return;
            }
        };
        let act = self.app.input(input);
        self.act(act, events);
    }

    fn window_event(&mut self, events: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        let act = match event {
            WindowEvent::RedrawRequested | WindowEvent::ScaleFactorChanged { .. } => Act::Redraw,
            // Another window has the keyboard now and keeps it.
            WindowEvent::Focused(false) => {
                self.hide(false);
                return;
            }
            WindowEvent::CloseRequested => Act::Hide,
            WindowEvent::ThemeChanged(theme) => self.app.input(Input::Dark(theme == Theme::Dark)),
            WindowEvent::ModifiersChanged(mods) => {
                let state = mods.state();
                self.mods = Mods {
                    ctrl: state.control_key(),
                    shift: state.shift_key(),
                    alt: state.alt_key(),
                };
                Act::Nothing
            }
            WindowEvent::CursorMoved { position, .. } => {
                let Some(window) = &self.window else {
                    return;
                };
                let at = position.to_logical::<f32>(window.scale_factor());
                let (x, y) = (at.x, at.y);
                self.pointer = (x, y);
                window.set_cursor(if self.app.ui.is_text(x, y) {
                    CursorIcon::Text
                } else {
                    CursorIcon::Default
                });
                self.app.mouse(Mouse::Move { x, y })
            }
            WindowEvent::MouseInput {
                state,
                button: MouseButton::Left,
                ..
            } => {
                let (x, y) = self.pointer;
                if state == ElementState::Pressed {
                    let again = self.pressed.filter(|(at, (left, top), _)| {
                        at.elapsed() < Duration::from_millis(400)
                            && (x - left).abs() + (y - top).abs() < 6.0
                    });
                    let count = again.map_or(1, |(.., count)| count % 3 + 1);
                    self.pressed = Some((Instant::now(), (x, y), count));
                    self.app.mouse(Mouse::Press { x, y, count })
                } else {
                    self.app.mouse(Mouse::Release)
                }
            }
            WindowEvent::MouseWheel { delta, .. } => {
                let lines = match delta {
                    MouseScrollDelta::LineDelta(_, lines) => -lines,
                    MouseScrollDelta::PixelDelta(moved) => -moved.y as f32 / 20.0,
                };
                self.app.mouse(Mouse::Scroll { lines })
            }
            WindowEvent::Ime(Ime::Commit(words)) => self.app.input(Input::PastedText(words)),
            WindowEvent::KeyboardInput { event, .. } if event.state == ElementState::Pressed => {
                let key = match (&event.logical_key, &event.text) {
                    (Pressed::Named(NamedKey::Enter), _) => Key::Enter,
                    (Pressed::Named(NamedKey::Escape), _) => Key::Escape,
                    (Pressed::Named(NamedKey::Tab), _) => Key::Tab,
                    (Pressed::Named(NamedKey::Backspace), _) => Key::Backspace,
                    (Pressed::Named(NamedKey::Delete), _) => Key::Delete,
                    (Pressed::Named(NamedKey::ArrowLeft), _) => Key::Left,
                    (Pressed::Named(NamedKey::ArrowRight), _) => Key::Right,
                    (Pressed::Named(NamedKey::ArrowUp), _) => Key::Up,
                    (Pressed::Named(NamedKey::ArrowDown), _) => Key::Down,
                    (Pressed::Named(NamedKey::Home), _) => Key::Home,
                    (Pressed::Named(NamedKey::End), _) => Key::End,
                    (Pressed::Character(letter), _) if self.mods.ctrl && !self.mods.alt => {
                        Key::Text(letter.to_string())
                    }
                    (_, Some(words)) => Key::Text(words.to_string()),
                    _ => return,
                };
                self.app.key(key, self.mods)
            }
            _ => return,
        };
        self.act(act, events);
    }
}
