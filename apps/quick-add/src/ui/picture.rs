//! Pasted pictures: small images for the box, and a form every provider takes.
use crate::core::outbox::PictureData;
use image::{DynamicImage, ImageFormat, codecs::jpeg::JpegEncoder};
use std::{fs, io::Cursor, path::Path};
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
    for pixel in bytes.as_chunks_mut::<4>().0 {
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
        return PictureData {
            mime: "image/png".into(),
            bytes,
        };
    }
    bytes.clear();
    let flat = DynamicImage::ImageRgb8(image.into_rgb8());
    match flat.write_with_encoder(JpegEncoder::new_with_quality(&mut bytes, 88)) {
        Ok(()) => PictureData {
            mime: "image/jpeg".into(),
            bytes,
        },
        Err(_) => data,
    }
}

/// A picture that was copied as a file.
pub fn from_file(path: &Path) -> Option<PictureData> {
    let end = path.extension()?.to_str()?.to_lowercase();
    let kind = match end.as_str() {
        "png" | "webp" | "gif" | "bmp" => end.as_str(),
        "jpg" | "jpeg" => "jpeg",
        _ => return None,
    };
    Some(PictureData {
        mime: format!("image/{kind}"),
        bytes: fs::read(path).ok()?,
    })
}

/// Whether a paste with both text and a picture is about the picture. A spreadsheet adds a picture
/// of the text it copies. A browser adds the address of the picture it copies.
pub fn is_meant(text: Option<&str>) -> bool {
    text.is_none_or(|text| {
        let text = text.trim();
        text.is_empty() || (text.starts_with("http") && !text.contains(char::is_whitespace))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_a_screenshot_as_it_is_and_converts_what_a_provider_refuses() {
        let mut bytes = Vec::new();
        let image = DynamicImage::new_rgba8(200, 100);
        image
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
            .unwrap();
        let png = PictureData {
            mime: "image/png".into(),
            bytes,
        };
        assert_eq!(sendable(png.clone()), png);
        assert_eq!(thumbnail(&png, 64).unwrap().height(), 32);

        let mut bytes = Vec::new();
        image
            .into_rgb8()
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Bmp)
            .unwrap();
        let bmp = PictureData {
            mime: "image/bmp".into(),
            bytes,
        };
        assert_eq!(sendable(bmp).mime, "image/png");
    }

    #[test]
    fn a_spreadsheet_means_its_text_and_a_browser_its_picture() {
        assert!(is_meant(None));
        assert!(is_meant(Some("https://example.com/a.png")));
        assert!(!is_meant(Some("1\t2")));
    }
}
