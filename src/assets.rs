use rust_embed::RustEmbed;

#[derive(RustEmbed)]
#[folder = "ui/"]
pub struct UiAssets;

#[derive(RustEmbed)]
#[folder = "testapp/"]
pub struct TestAppAssets;

pub fn mime_for(file: &str) -> Option<&'static str> {
    let ext = match file.rfind('.') {
        Some(dot) => &file[dot..],
        None => return None,
    };
    match ext {
        ".html" => Some("text/html; charset=utf-8"),
        ".js" => Some("text/javascript; charset=utf-8"),
        ".css" => Some("text/css; charset=utf-8"),
        ".svg" => Some("image/svg+xml"),
        ".png" => Some("image/png"),
        ".webmanifest" => Some("application/manifest+json"),
        _ => None,
    }
}

pub fn ui_file(name: &str) -> Option<Vec<u8>> {
    UiAssets::get(name).map(|file| file.data.into_owned())
}

pub fn testapp_file(name: &str) -> Option<Vec<u8>> {
    TestAppAssets::get(name).map(|file| file.data.into_owned())
}

pub fn ui_static_assets() -> std::collections::HashSet<String> {
    let mut set = std::collections::HashSet::new();
    for name in UiAssets::iter() {
        let name = name.as_ref();
        if !name.ends_with(".html") && mime_for(name).is_some() {
            set.insert(name.to_string());
        }
    }
    set
}
