use cosmic_text::{
    Buffer, Color, Editor, Ellipsize, EllipsizeHeightLimit, FontSystem, Metrics, Shaping,
    SwashCache, Wrap,
};
use tiny_skia::{
    FillRule, FilterQuality, Paint, Path, PathBuilder, Pixmap, PixmapPaint, PremultipliedColorU8,
    Rect, Stroke, Transform,
};

pub struct Palette {
    panel: Color,
    pub border: Color,
    pub text: Color,
    pub muted: Color,
    pub accent: Color,
    pub warning: Color,
    selection: Color,
}

impl Palette {
    pub fn new(dark: bool) -> Self {
        let rgb = Color::rgb;
        if dark {
            Self {
                panel: rgb(28, 28, 31),
                border: rgb(62, 62, 70),
                text: rgb(238, 238, 240),
                muted: rgb(150, 150, 160),
                accent: rgb(139, 155, 255),
                warning: rgb(245, 178, 90),
                selection: rgb(62, 72, 130),
            }
        } else {
            Self {
                panel: rgb(255, 255, 255),
                border: rgb(205, 205, 212),
                text: rgb(24, 24, 27),
                muted: rgb(105, 105, 115),
                accent: rgb(66, 84, 214),
                warning: rgb(160, 90, 0),
                selection: rgb(200, 209, 255),
            }
        }
    }
}

pub struct Canvas<'a> {
    pub pixmap: &'a mut Pixmap,
    pub scale: f32,
    pub fonts: &'a mut FontSystem,
    pub glyphs: &'a mut SwashCache,
}

fn paint(color: Color) -> Paint<'static> {
    let mut paint = Paint::default();
    paint.set_color_rgba8(color.r(), color.g(), color.b(), color.a());
    paint
}

fn rounded(x: f32, y: f32, w: f32, h: f32, r: f32) -> Option<Path> {
    // The distance that makes a cubic curve a quarter circle.
    let k = r * 0.5523;
    let (right, bottom) = (x + w, y + h);
    let mut path = PathBuilder::new();
    path.move_to(x + r, y);
    path.line_to(right - r, y);
    path.cubic_to(right - r + k, y, right, y + r - k, right, y + r);
    path.line_to(right, bottom - r);
    path.cubic_to(
        right,
        bottom - r + k,
        right - r + k,
        bottom,
        right - r,
        bottom,
    );
    path.line_to(x + r, bottom);
    path.cubic_to(x + r - k, bottom, x, bottom - r + k, x, bottom - r);
    path.line_to(x, y + r);
    path.cubic_to(x, y + r - k, x + r - k, y, x + r, y);
    path.close();
    path.finish()
}

/// Text arrives as small rectangles of one colour, mostly single pixels.
fn blend(pixmap: &mut Pixmap, x: i32, y: i32, w: u32, h: u32, color: Color) {
    let alpha = u32::from(color.a());
    if alpha == 0 {
        return;
    }
    let (width, height) = (pixmap.width() as i32, pixmap.height() as i32);
    let mix = |over: u8, under: u8| {
        ((u32::from(over) * alpha + u32::from(under) * (255 - alpha) + 127) / 255) as u8
    };
    for row in y.max(0)..(y + h as i32).min(height) {
        for column in x.max(0)..(x + w as i32).min(width) {
            let pixel = &mut pixmap.pixels_mut()[(row * width + column) as usize];
            let a = mix(255, pixel.alpha());
            if let Some(mixed) = PremultipliedColorU8::from_rgba(
                mix(color.r(), pixel.red()).min(a),
                mix(color.g(), pixel.green()).min(a),
                mix(color.b(), pixel.blue()).min(a),
                a,
            ) {
                *pixel = mixed;
            }
        }
    }
}

impl Canvas<'_> {
    fn transform(&self) -> Transform {
        Transform::from_scale(self.scale, self.scale)
    }

    fn fill(&mut self, path: Option<Path>, color: Color) {
        let transform = self.transform();
        if let Some(path) = path {
            self.pixmap
                .fill_path(&path, &paint(color), FillRule::Winding, transform, None);
        }
    }

    pub fn panel(&mut self, width: f32, height: f32, colors: &Palette) {
        // Windows rounds the window itself.
        let radius = if cfg!(windows) { 0.0 } else { 14.0 };
        let path = rounded(0.5, 0.5, width - 1.0, height - 1.0, radius);
        self.fill(path.clone(), colors.panel);
        let transform = self.transform();
        if let Some(path) = path {
            let stroke = Stroke::default();
            self.pixmap
                .stroke_path(&path, &paint(colors.border), &stroke, transform, None);
        }
    }

    pub fn highlight(&mut self, x: f32, y: f32, w: f32, h: f32, colors: &Palette) {
        self.fill(rounded(x, y, w, h, 7.0), colors.selection);
    }

    pub fn line(&mut self, x: f32, y: f32, w: f32, color: Color) {
        let path = Rect::from_xywh(x, y, w, 1.0).map(PathBuilder::from_rect);
        self.fill(path, color);
    }

    pub fn thumb(&mut self, image: Option<&Pixmap>, x: f32, y: f32, size: f32, colors: &Palette) {
        self.fill(rounded(x, y, size, size, 6.0), colors.border);
        if let Some(image) = image {
            self.image(image, x, y, size);
        }
        // The cross that removes it.
        self.fill(
            rounded(x + size - 19.0, y + 3.0, 16.0, 16.0, 8.0),
            colors.text,
        );
        let mut cross = PathBuilder::new();
        let (left, top) = (x + size - 13.5, y + 8.5);
        cross.move_to(left, top);
        cross.line_to(left + 5.0, top + 5.0);
        cross.move_to(left + 5.0, top);
        cross.line_to(left, top + 5.0);
        if let Some(cross) = cross.finish() {
            let stroke = Stroke {
                width: 1.5,
                ..Stroke::default()
            };
            let transform = self.transform();
            self.pixmap
                .stroke_path(&cross, &paint(colors.panel), &stroke, transform, None);
        }
    }

    fn image(&mut self, image: &Pixmap, x: f32, y: f32, size: f32) {
        let fit = (size - 4.0) * self.scale / image.width().max(image.height()) as f32;
        let (w, h) = (image.width() as f32 * fit, image.height() as f32 * fit);
        let transform = Transform::from_scale(fit, fit).post_translate(
            (x + size / 2.0) * self.scale - w / 2.0,
            (y + size / 2.0) * self.scale - h / 2.0,
        );
        let paint = PixmapPaint {
            quality: FilterQuality::Bilinear,
            ..PixmapPaint::default()
        };
        self.pixmap
            .draw_pixmap(0, 0, image.as_ref(), &paint, transform, None);
    }

    fn layout(&mut self, text: &str, room: f32, size: f32, line: f32) -> (Buffer, f32) {
        let metrics = Metrics::new(size * self.scale, line * self.scale);
        let mut buffer = Buffer::new(self.fonts, metrics);
        buffer.set_wrap(Wrap::None);
        buffer.set_ellipsize(Ellipsize::End(EllipsizeHeightLimit::Lines(1)));
        buffer.set_size(Some(room * self.scale), Some(line * self.scale));
        let text = text.replace('\n', " ");
        buffer.set_text(&text, &super::attrs(), Shaping::Advanced, None);
        buffer.shape_until_scroll(self.fonts, false);
        let used = buffer
            .layout_runs()
            .map(|run| run.line_w)
            .fold(0.0, f32::max);
        (buffer, used / self.scale)
    }

    fn text(&mut self, buffer: &mut Buffer, x: f32, y: f32, color: Color) {
        let (left, top) = ((x * self.scale) as i32, (y * self.scale) as i32);
        let pixmap = &mut *self.pixmap;
        buffer.draw(self.fonts, self.glyphs, color, |x, y, w, h, color| {
            blend(pixmap, left + x, top + y, w, h, color);
        });
    }

    /// Draws one line, cut off where the room ends. Returns the width it took.
    #[allow(clippy::too_many_arguments)]
    pub fn label(
        &mut self,
        text: &str,
        x: f32,
        y: f32,
        room: f32,
        size: f32,
        line: f32,
        color: Color,
    ) -> f32 {
        let (mut buffer, used) = self.layout(text, room, size, line);
        self.text(&mut buffer, x, y, color);
        used
    }

    pub fn label_right(
        &mut self,
        text: &str,
        right: f32,
        y: f32,
        size: f32,
        line: f32,
        color: Color,
    ) {
        let (mut buffer, used) = self.layout(text, 300.0, size, line);
        self.text(&mut buffer, right - used, y, color);
    }

    pub fn editor(
        &mut self,
        editor: &mut Editor<'static>,
        x: f32,
        y: f32,
        colors: &Palette,
        focused: bool,
    ) {
        let (left, top) = ((x * self.scale) as i32, (y * self.scale) as i32);
        let caret_width = (1.5 * self.scale).round().max(1.0) as u32;
        let caret = if focused {
            colors.accent
        } else {
            Color::rgba(0, 0, 0, 0)
        };
        let pixmap = &mut *self.pixmap;
        editor.draw(
            self.fonts,
            self.glyphs,
            colors.text,
            caret,
            colors.selection,
            colors.text,
            |x, y, w, h, color| {
                let w = if color == caret && w == 1 && h > 1 {
                    caret_width
                } else {
                    w
                };
                blend(pixmap, left + x, top + y, w, h, color);
            },
        );
    }
}
