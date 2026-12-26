//! Pasted pictures: small images for the box, and a form every provider takes.
use crate::core::outbox::PictureData;
use image::{DynamicImage, ImageFormat, codecs::jpeg::JpegEncoder};
use std::io::Cursor;
use tiny_skia::{IntSize, Pixmap};

/// The server's limit for one picture.
const MAX_BYTES: usize = 10 * 1024 * 1024;
const TAKEN: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

fn decode(data: &PictureData) -> Option<DynamicImage> {
    image::load_from_memory(&data.bytes).ok()
}

pub fn thumbnail(data: &PictureData, size: u32) -> Option<Pixmap> {
    let small = decode(data)?.thumbnail(size, size).into_rgba8();
    let area = IntSize::from_wh(small.width(), small.height())?;
    let mut bytes = small.into_raw();
    for pixel in bytes.chunks_exact_mut(4) {
        let alpha = u16::from(pixel[3]);
        for channel in &mut pixel[..3] {
            *channel = (u16::from(*channel) * alpha / 255) as u8;
        }
    }
    Pixmap::from_vec(bytes, area)
}

/// Keeps the original bytes unless the server or a provider would not take them.
pub fn sendable(data: PictureData) -> PictureData {
    if data.bytes.len() <= MAX_BYTES && TAKEN.contains(&data.mime.as_str()) {
        return data;
    }
    let Some(image) = decode(&data) else {
        return data;
    };
    let mut bytes = Vec::new();
    let png = image.write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png);
    if png.is_ok() && bytes.len() <= MAX_BYTES {
        return PictureData { mime: "image/png".into(), bytes };
    }
    bytes.clear();
    let flat = DynamicImage::ImageRgb8(image.into_rgb8());
    match flat.write_with_encoder(JpegEncoder::new_with_quality(&mut bytes, 88)) {
        Ok(()) => PictureData { mime: "image/jpeg".into(), bytes },
        Err(_) => data,
    }
}
