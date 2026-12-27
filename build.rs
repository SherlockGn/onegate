fn main() {
    println!("cargo:rerun-if-env-changed=ONEGATE_VERSION");
    println!("cargo:rerun-if-changed=.git/HEAD");
    let version = std::env::var("ONEGATE_VERSION").ok().unwrap_or_else(|| {
        std::process::Command::new("git")
            .args(["rev-parse", "--short", "HEAD"])
            .output()
            .ok()
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .filter(|text| !text.is_empty())
            .unwrap_or_else(|| "0.0.0".to_string())
    });
    println!("cargo:rustc-env=ONEGATE_VERSION={}", version);
}
