//! What Typst needs besides the session's files: fonts and Universe packages.
//! The browser preview and the server's PDF export use the same ones, so the
//! preview matches the PDF.

pub mod export;
pub mod process;

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use openidconnect::reqwest;

/// Noto Color Emoji 2.051. Of its formats only this one, with bitmaps, is drawn
/// by the browser's renderer as well as in PDFs.
static EMOJI_FONT: &[u8] = include_bytes!("../../fonts/NotoColorEmoji.ttf");

/// The fonts bundled with Typst and one for emoji, as font files.
pub fn fonts() -> Vec<&'static [u8]> {
    typst_assets::fonts().chain([EMOJI_FONT]).collect()
}

/// The same fonts, each under a name made from its contents, so a browser can
/// keep one forever and still get the new file when the fonts change.
pub fn named_fonts() -> &'static [(String, &'static [u8])] {
    use sha2::{Digest, Sha256};
    static FONTS: std::sync::OnceLock<Vec<(String, &'static [u8])>> = std::sync::OnceLock::new();
    FONTS.get_or_init(|| {
        fonts()
            .into_iter()
            .map(|font| (hex::encode(&Sha256::digest(font)[..12]), font))
            .collect()
    })
}

/// The emoji font's name among `named_fonts`.
pub fn emoji_font_name() -> &'static str {
    let (name, _) = named_fonts()
        .last()
        .expect("the emoji font is the last one");
    name
}

/// Whether a workspace file is a font that documents can use (`preview/worker.ts` agrees).
pub fn is_font(path: &str) -> bool {
    let extension = Path::new(path).extension().and_then(|e| e.to_str());
    extension.is_some_and(|e| ["ttf", "otf", "ttc", "otc"].contains(&&*e.to_ascii_lowercase()))
}

/// Typst Universe packages, downloaded once and kept on disk.
pub struct PackageCache {
    dir: PathBuf,
    http: reqwest::Client,
}

impl PackageCache {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            http: reqwest::Client::new(),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The `.tar.gz` of a `@preview` package, or `None` if Universe has no such package.
    pub async fn archive(&self, name: &str, version: &str) -> Result<Option<Vec<u8>>> {
        if !is_package_name(name) || !is_version(version) {
            bail!("invalid package {name}:{version}");
        }
        let file = format!("{name}-{version}.tar.gz");
        let path = self.dir.join("preview").join(&file);
        if let Some(bytes) = read_if_exists(&path).await? {
            return Ok(Some(bytes));
        }

        let url = format!("https://packages.typst.org/preview/{file}");
        let response = self
            .http
            .get(&url)
            .send()
            .await
            .with_context(|| format!("fetching {url}"))?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let bytes = response.error_for_status()?.bytes().await?.to_vec();

        // Write beside the target, then rename, so a reader never sees half a file.
        tokio::fs::create_dir_all(path.parent().expect("has a parent")).await?;
        let partial = path.with_extension(format!("partial-{}", uuid::Uuid::new_v4()));
        tokio::fs::write(&partial, &bytes).await?;
        tokio::fs::rename(&partial, &path).await?;
        Ok(Some(bytes))
    }
}

async fn read_if_exists(path: &Path) -> Result<Option<Vec<u8>>> {
    match tokio::fs::read(path).await {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Splits `name-1.2.3.tar.gz` into the package name and version.
pub fn parse_archive_name(file: &str) -> Option<(&str, &str)> {
    let (name, version) = file.strip_suffix(".tar.gz")?.rsplit_once('-')?;
    (is_package_name(name) && is_version(version)).then_some((name, version))
}

fn is_package_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_version(s: &str) -> bool {
    let mut parts = s.split('.');
    let number = |p: Option<&str>| {
        p.is_some_and(|p| !p.is_empty() && p.len() <= 9 && p.bytes().all(|b| b.is_ascii_digit()))
    };
    number(parts.next()) && number(parts.next()) && number(parts.next()) && parts.next().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_names() {
        assert_eq!(
            parse_archive_name("cetz-0.3.4.tar.gz"),
            Some(("cetz", "0.3.4"))
        );
        assert_eq!(
            parse_archive_name("a-b-c-10.0.1.tar.gz"),
            Some(("a-b-c", "10.0.1"))
        );
        for bad in [
            "cetz-0.3.tar.gz",
            "cetz.tar.gz",
            "../x-1.0.0.tar.gz",
            "cetz-0.3.4.zip",
            "Cetz-1.0.0.tar.gz",
            "x-1.0.0/../y.tar.gz",
        ] {
            assert_eq!(parse_archive_name(bad), None, "{bad}");
        }
    }

    #[test]
    fn bundled_fonts_are_present() {
        assert!(fonts().len() > 10);
    }
}
