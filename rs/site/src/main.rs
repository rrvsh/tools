// Askama 0.16 uses syn 3 while serde's derive macros still use syn 2.
#![allow(clippy::multiple_crate_versions)]

mod app;

#[tokio::main]
async fn main() {
    app::serve().await;
}
