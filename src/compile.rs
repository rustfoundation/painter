#![allow(clippy::module_name_repetitions)]

use crate::crate_fs::{CrateEntry, CrateFs};
use crate::index::open_index;
use crate::rules::BuildRules;
use crates_index::Crate;
use rayon::prelude::*;
use std::{path::Path, sync::Mutex};
use walkdir::WalkDir;

#[derive(thiserror::Error, Debug)]
pub enum Error {
    #[error("IO Error: {0}")]
    IoError(#[from] std::io::Error),
    #[error("Crate compilation failed:\n{0}")]
    CompileFailed(String),
    #[error("Clean stage failed")]
    CleanFailure(std::process::Output),
    #[error("Thread pool error: {0}")]
    ThreadPool(#[from] rayon::ThreadPoolBuildError),
    #[error("LLVM IR failure: {0}")]
    LLVMError(String),
    #[error("Indexing Error: {0}")]
    IndexError(#[from] crates_index::Error),
    #[error("Crate FS Error: {0}")]
    CrateFsError(#[from] crate::crate_fs::Error),
    #[error("Build rules error: {0}")]
    RulesError(#[from] crate::rules::Error),
}

/// # Panics
/// If `cargo` cannot be spawned.
///
/// # Errors
/// `Error::CleanFailure` if `cargo clean` exits non-zero.
pub fn clean(path: &Path, toolchain: &str) -> Result<(), Error> {
    let output = std::process::Command::new("cargo")
        .arg(format!("+{toolchain}"))
        .arg("clean")
        .current_dir(path)
        .output()
        .unwrap();

    // The target dir may already be gone; that is not an error.
    let _ = std::fs::remove_dir_all(path.join("target"));

    if output.status.success() {
        Ok(())
    } else {
        Err(Error::CleanFailure(output))
    }
}

/// Dot-prefixed so bytecode scans and exports skip it.
pub const STAGING_DIR: &str = ".painter-staging";

/// Only the analyzed crate emits bitcode, so optimizing dependencies is wasted work. `"*"` does
/// not match workspace members, so the analyzed crate keeps the release profile.
pub const DEPS_OPT_LEVEL: &str = r#"profile.release.package."*".opt-level=0"#;

pub const DEFAULT_TOOLCHAIN: &str = "1.67";

/// How one crate is built.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildOptions {
    /// rustup toolchains, tried in order until one builds the crate. Every one must ship an LLVM
    /// that the linked `llvm-ir` can read.
    pub toolchains: Vec<String>,
    /// Also build every `bin` target, in addition to the library when there is one.
    pub bins: bool,
    /// When every toolchain fails, retry the last one with `RUSTC_BOOTSTRAP=1`, which lets a
    /// stable compiler accept `#![feature(..)]`.
    pub allow_unstable: bool,
}

impl Default for BuildOptions {
    fn default() -> Self {
        Self {
            toolchains: vec![DEFAULT_TOOLCHAIN.to_string()],
            bins: false,
            allow_unstable: false,
        }
    }
}

impl BuildOptions {
    #[must_use]
    pub fn with_toolchain(toolchain: impl Into<String>) -> Self {
        Self {
            toolchains: vec![toolchain.into()],
            ..Self::default()
        }
    }

    /// `(toolchain, unstable)` in the order they are tried.
    fn attempts(&self) -> Vec<(&str, bool)> {
        let mut attempts: Vec<(&str, bool)> = self
            .toolchains
            .iter()
            .map(|t| (t.as_str(), false))
            .collect();
        if self.allow_unstable
            && let Some(last) = self.toolchains.last()
        {
            attempts.push((last.as_str(), true));
        }
        attempts
    }
}

/// The targets of the package at the root of a source tree.
#[derive(Debug, Default, PartialEq, Eq)]
struct Targets {
    lib: bool,
    bins: Vec<String>,
}

const LIB_KINDS: [&str; 6] = ["lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro"];

/// Reads the `cargo metadata --no-deps` document. `None` if it has no package.
fn parse_targets(metadata: &[u8], src_path: &Path) -> Option<Targets> {
    let doc: serde_json::Value = serde_json::from_slice(metadata).ok()?;
    let packages = doc.get("packages")?.as_array()?;
    let manifest = src_path.join("Cargo.toml");
    let manifest = manifest.canonicalize().unwrap_or(manifest);
    // A tarball that is its own workspace root may list members; the root package is ours.
    let package = packages
        .iter()
        .find(|p| {
            p.get("manifest_path")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|m| Path::new(m) == manifest)
        })
        .or_else(|| packages.first())?;

    let mut targets = Targets::default();
    for t in package.get("targets")?.as_array()? {
        let kinds: Vec<&str> = t
            .get("kind")
            .and_then(serde_json::Value::as_array)
            .map_or_default(|k| k.iter().filter_map(serde_json::Value::as_str).collect());
        if kinds.iter().any(|k| LIB_KINDS.contains(k)) {
            targets.lib = true;
        } else if kinds.contains(&"bin")
            && let Some(name) = t.get("name").and_then(serde_json::Value::as_str)
        {
            targets.bins.push(name.to_string());
        }
    }
    Some(targets)
}

fn cargo(toolchain: &str, unstable: bool, src_path: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new("cargo");
    cmd.arg(format!("+{toolchain}")).current_dir(src_path);
    if unstable {
        cmd.env("RUSTC_BOOTSTRAP", "1");
    }
    cmd
}

/// `None` when cargo cannot describe the package; the build then reports why.
fn discover_targets(toolchain: &str, unstable: bool, src_path: &Path) -> Option<Targets> {
    let output = cargo(toolchain, unstable, src_path)
        .args(["metadata", "--no-deps", "--format-version", "1"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_targets(&output.stdout, src_path)
}

// rustc output for a broken crate can run to megabytes.
fn stderr_tail(output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let tail: Vec<&str> = stderr.lines().rev().take(40).collect();
    let tail: Vec<&str> = tail.into_iter().rev().collect();
    tail.join("\n")
}

/// Builds one target (`["--lib"]` or `["--bin", name]`) and copies the bitcode it emitted into
/// `staging`. Returns how many files were copied.
fn build_target(
    toolchain: &str,
    unstable: bool,
    src_path: &Path,
    target: &[&str],
    staging: &Path,
) -> Result<usize, Error> {
    // LTO off: less cross-crate inlining keeps more call edges visible.
    let output = cargo(toolchain, unstable, src_path)
        .args(["--config", DEPS_OPT_LEVEL, "rustc", "--release"])
        .args(target)
        .args([
            "--",
            "-g",
            "--emit=llvm-bc",
            "-C",
            "lto=off",
            // Old crates `#![deny(...)]` lints that newer compilers now fire.
            "--cap-lints=warn",
        ])
        .output()
        .unwrap();

    log::trace!(
        "built {target:?} in {} with result: {output:?}",
        src_path.display()
    );

    if !output.status.success() {
        return Err(Error::CompileFailed(stderr_tail(&output)));
    }

    // Bitcode from an earlier target of the same attempt is copied again under the same name.
    let mut copied = 0usize;
    for e in WalkDir::new(src_path)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| e.path().extension().is_some_and(|x| x == "bc"))
    {
        let dest = staging.join(e.file_name());
        if !dest.exists() {
            copied += 1;
        }
        std::fs::copy(e.path(), dest)?;
    }
    Ok(copied)
}

/// One attempt with one toolchain: the library, then (with `bins`) every bin target. A crate with
/// a library fails only if the library fails; a bin-only crate needs at least one bin to build.
fn build_attempt(
    fullname: &str,
    toolchain: &str,
    unstable: bool,
    bins: bool,
    src_path: &Path,
    staging: &Path,
) -> Result<usize, Error> {
    let targets = if bins {
        discover_targets(toolchain, unstable, src_path)
    } else {
        None
    };
    // Without a target list, `--lib` either builds or makes cargo say what is wrong.
    let Some(targets) = targets.filter(|t| t.lib || !t.bins.is_empty()) else {
        return build_target(toolchain, unstable, src_path, &["--lib"], staging);
    };

    let mut copied = 0usize;
    if targets.lib {
        copied += build_target(toolchain, unstable, src_path, &["--lib"], staging)?;
    }

    let mut built_bins = 0usize;
    let mut last_error = None;
    for bin in &targets.bins {
        match build_target(toolchain, unstable, src_path, &["--bin", bin], staging) {
            Ok(n) => {
                copied += n;
                built_bins += 1;
            }
            Err(e) => {
                log::warn!("{fullname}: bin target {bin} failed with {toolchain}: {e}");
                last_error = Some(e);
            }
        }
    }

    match last_error {
        Some(e) if !targets.lib && built_bins == 0 => Err(e),
        _ => Ok(copied),
    }
}

/// Builds the crate with the first toolchain of `opts` that works and moves its bitcode to
/// `<bc_root>/<name>-<version>`.
///
/// # Panics
/// If `cargo` cannot be spawned, or `opts.toolchains` is empty.
///
/// # Errors
/// `Error::CompileFailed` with the tail of stderr of the last attempt if every attempt fails.
pub fn compile_crate<PS: AsRef<Path>, PC: AsRef<Path>>(
    name: &str,
    version: &str,
    src_path: PS,
    bc_root: PC,
    opts: &BuildOptions,
) -> Result<(), Error> {
    let fullname = format!("{name}-{version}");
    let src_path = src_path.as_ref();
    let output_dir = bc_root.as_ref().join(&fullname);
    let staging = bc_root.as_ref().join(STAGING_DIR).join(&fullname);
    let attempts = opts.attempts();
    assert!(!attempts.is_empty(), "no toolchain to compile with");

    log::info!("Compiling: {} @ {}", fullname, output_dir.display());

    let mut failure = None;
    for (toolchain, unstable) in attempts {
        // Stage then rename so a `<name>-<version>` dir is always complete: an interrupted copy
        // must not look finished to update-only or a concurrent exporter.
        if staging.exists() {
            std::fs::remove_dir_all(&staging)?;
        }
        std::fs::create_dir_all(&staging)?;

        let label = if unstable {
            format!("{toolchain} with unstable features")
        } else {
            toolchain.to_string()
        };
        let result = build_attempt(
            &fullname, toolchain, unstable, opts.bins, src_path, &staging,
        );
        let cleaned = clean(src_path, toolchain);

        match result {
            Ok(copied) => {
                if output_dir.exists() {
                    std::fs::remove_dir_all(&output_dir)?;
                }
                std::fs::rename(&staging, &output_dir)?;
                log::info!("Compiled: {fullname}, {copied} bitcode file(s)");
                log::info!("{fullname}: built with toolchain {label}");
                return cleaned;
            }
            Err(e) => {
                if let Err(e) = cleaned {
                    log::warn!("{fullname}: clean after failed compile also failed: {e}");
                }
                log::info!("{fullname}: toolchain {label} failed");
                std::fs::remove_dir_all(&staging)?;
                failure = Some(match e {
                    Error::CompileFailed(tail) => {
                        Error::CompileFailed(format!("[toolchain {label}]\n{tail}"))
                    }
                    other => other,
                });
            }
        }
    }

    Err(failure.expect("at least one attempt ran"))
}

#[derive(Debug, Clone)]
pub struct CompileOptions {
    pub update_only: bool,
    pub build: BuildOptions,
    /// Bounds requests to external sources such as ecosyste.ms.
    pub rules_concurrency: usize,
    /// `None` is one per CPU. Each job is a `cargo` that may spawn more `rustc`s for dependencies.
    pub jobs: Option<usize>,
}

impl Default for CompileOptions {
    fn default() -> Self {
        Self {
            update_only: true,
            build: BuildOptions::default(),
            rules_concurrency: 16,
            jobs: None,
        }
    }
}

/// Failures are logged, not returned, so a bad crate never stops the sweep. The extraction is
/// always purged so the sources root only holds in-flight crates.
fn compile_version(
    name: &str,
    version: &str,
    fs: &Mutex<CrateFs>,
    bc_root: &Path,
    opts: &CompileOptions,
) {
    let fullname = format!("{name}-{version}");
    let entry = CrateEntry::from_parts(name, version);
    let purge = |entry: &CrateEntry| {
        if let Err(e) = fs.lock().unwrap().purge(entry) {
            log::warn!("{fullname}: removing extracted sources failed: {e}");
        }
    };

    if opts.update_only && bc_root.join(&fullname).exists() {
        log::info!("{fullname} bytecode exists, skipping..");
        // Sources left behind by an interrupted earlier run.
        purge(&entry);
        return;
    }

    let src_path = {
        let mut lock = fs.lock().unwrap();
        match lock.open_entry(entry.clone()) {
            Ok(entry) => entry.path().to_path_buf(),
            Err(e) => {
                log::error!("Opening failed on {fullname}: {e}");
                return;
            }
        }
    };

    if let Err(e) = compile_crate(name, version, &src_path, bc_root, &opts.build) {
        log::error!("{fullname} failed: {e}");
    }
    purge(&entry);
}

async fn select_work(
    mut crates: tokio::sync::mpsc::Receiver<Crate>,
    rules: &dyn BuildRules,
    concurrency: usize,
) -> Vec<(String, String)> {
    let concurrency = concurrency.max(1);
    let mut work = Vec::new();
    let mut chunk = Vec::with_capacity(concurrency);
    loop {
        chunk.clear();
        if crates.recv_many(&mut chunk, concurrency).await == 0 {
            break;
        }
        let tasks = chunk.iter().map(|c| rules.select_versions(c));
        for (c, selected) in chunk.iter().zip(futures::future::join_all(tasks).await) {
            match selected {
                Ok(versions) => work.extend(
                    versions
                        .into_iter()
                        .map(|v| (c.name().to_string(), v.version().to_string())),
                ),
                Err(e) => log::error!("rules failed for {}: {e}", c.name()),
            }
        }
    }
    work
}

const PLAN_QUEUE: usize = 4096;

/// # Panics
/// If the index walk task panics.
///
/// # Errors
/// If the index cannot be opened or the rules cannot produce their candidate set.
pub async fn plan(
    rules: &dyn BuildRules,
    concurrency: usize,
) -> Result<Vec<(String, String)>, Error> {
    let index = open_index()?;
    let (tx, rx) = tokio::sync::mpsc::channel(PLAN_QUEUE);

    // Parsing git blobs is CPU bound; the bounded channel keeps the walk from outrunning the rules.
    let walker = if let Some(names) = rules.candidate_crates().await? {
        log::info!("rules selected {} candidate crates", names.len());
        tokio::task::spawn_blocking(move || {
            for name in names {
                match index.crate_(&name) {
                    Some(c) => {
                        if tx.blocking_send(c).is_err() {
                            return;
                        }
                    }
                    // ecosyste.ms keeps records of crates deleted from crates.io.
                    None => log::warn!("Crate not found in index, skipping: {name}"),
                }
            }
        })
    } else {
        log::info!("rules apply to every crate in the index");
        tokio::task::spawn_blocking(move || {
            index.crates_parallel().for_each(|c| match c {
                Ok(c) => {
                    // The receiver only goes away when the consumer gave up.
                    let _ = tx.blocking_send(c);
                }
                Err(e) => log::error!("index walk failed: {e}"),
            });
        })
    };

    let work = select_work(rx, rules, concurrency).await;
    walker.await.expect("index walk task panicked");

    log::info!("planned {} crate versions to build", work.len());
    Ok(work)
}

/// # Errors
/// If planning fails or the compile pool cannot be built. Per-crate build failures are logged.
pub async fn compile_all<P: AsRef<Path> + Send + Sync>(
    fs: CrateFs,
    bc_root: P,
    opts: CompileOptions,
    rules: &dyn BuildRules,
) -> Result<(), Error> {
    use rayon::iter::{IntoParallelIterator, ParallelIterator};

    let work = plan(rules, opts.rules_concurrency).await?;

    // Half-copied bitcode from an interrupted earlier run.
    let staging = bc_root.as_ref().join(STAGING_DIR);
    if staging.exists() {
        std::fs::remove_dir_all(&staging)?;
    }

    // Dedicated pool so `jobs` bounds concurrent `cargo` processes.
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(opts.jobs.unwrap_or(0))
        .build()?;
    log::info!(
        "compiling {} crate versions, {} at a time",
        work.len(),
        pool.current_num_threads()
    );

    let fs = Mutex::new(fs);
    let bc_root = bc_root.as_ref();
    pool.install(|| {
        work.into_par_iter().for_each(|(name, version)| {
            compile_version(&name, &version, &fs, bc_root, &opts);
        });
    });

    Ok(())
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::path::Path;

    pub const TEST_TOOLCHAIN_ENV: &str = "PAINTER_TEST_TOOLCHAIN";

    /// Its LLVM must not be newer than the one `llvm-ir` links against (1.99 ships LLVM 23,
    /// rejected with "Invalid record"). 1.96.1 ships LLVM 22.
    pub fn test_toolchain() -> String {
        std::env::var(TEST_TOOLCHAIN_ENV).unwrap_or_else(|_| "1.96.1".to_string())
    }

    pub fn write_fixture_crate(root: &Path, name: &str, version: &str) -> std::path::PathBuf {
        let dir = root.join(format!("{name}-{version}"));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(
            dir.join("Cargo.toml"),
            format!(
                "[package]\nname = \"{name}\"\nversion = \"{version}\"\nedition = \"2021\"\n\n[lib]\n"
            ),
        )
        .unwrap();
        std::fs::write(
            dir.join("src/lib.rs"),
            "#[inline(never)]\npub fn callee(x: u32) -> u32 { x.wrapping_mul(3) }\n\
             pub fn caller(x: u32) -> u32 { callee(x) + 1 }\n",
        )
        .unwrap();
        dir
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{test_toolchain, write_fixture_crate};
    use super::*;
    use crate::crate_fs::CrateFsConfig;

    #[test]
    fn default_options() {
        let o = CompileOptions::default();
        assert!(o.update_only);
        assert_eq!(o.build.toolchains, [DEFAULT_TOOLCHAIN]);
        assert!(!o.build.bins);
        assert!(!o.build.allow_unstable);
        assert_eq!(o.rules_concurrency, 16);
        assert_eq!(o.jobs, None);
    }

    #[test]
    fn compile_version_removes_sources() {
        let tmp = tempfile::tempdir().unwrap();
        let crates = tmp.path().join("crates");
        let sources = tmp.path().join("sources");
        let bc_root = tmp.path().join("bc");
        std::fs::create_dir_all(&crates).unwrap();
        std::fs::create_dir_all(&sources).unwrap();

        let staging = tmp.path().join("staging");
        let dir = write_fixture_crate(&staging, "painter_fixture", "0.1.0");
        let gz = flate2::write::GzEncoder::new(
            std::fs::File::create(crates.join("painter_fixture-0.1.0.crate")).unwrap(),
            flate2::Compression::fast(),
        );
        let mut tar = tar::Builder::new(gz);
        tar.append_dir_all("painter_fixture-0.1.0", &dir).unwrap();
        tar.into_inner().unwrap().finish().unwrap();

        let fs = Mutex::new(CrateFs::new(CrateFsConfig::with_paths(&crates, &sources)).unwrap());
        let opts = CompileOptions {
            build: BuildOptions::with_toolchain(test_toolchain()),
            ..CompileOptions::default()
        };
        compile_version("painter_fixture", "0.1.0", &fs, &bc_root, &opts);
        assert!(bc_root.join("painter_fixture-0.1.0").is_dir());
        let extracted = sources.join("painter_fixture-0.1.0");
        assert!(!extracted.exists(), "sources survived the build");

        // As an interrupted run leaves behind.
        std::fs::create_dir_all(extracted.join("src")).unwrap();
        compile_version("painter_fixture", "0.1.0", &fs, &bc_root, &opts);
        assert!(
            !extracted.exists(),
            "stale sources of a built version survived"
        );
    }

    #[test]
    fn compile_crate_emits_bitcode_and_cleans_up() {
        let tmp = tempfile::tempdir().unwrap();
        let src = write_fixture_crate(tmp.path(), "painter_fixture", "0.1.0");
        let bc_root = tmp.path().join("bc");

        compile_crate(
            "painter_fixture",
            "0.1.0",
            &src,
            &bc_root,
            &BuildOptions::with_toolchain(test_toolchain()),
        )
        .unwrap();

        let out = bc_root.join("painter_fixture-0.1.0");
        let bcs: Vec<_> = std::fs::read_dir(&out)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.path().extension().is_some_and(|x| x == "bc"))
            .collect();
        assert!(!bcs.is_empty(), "no .bc copied into {}", out.display());
        assert!(!src.join("target").exists(), "cargo clean did not run");
        let staging = bc_root.join(STAGING_DIR);
        assert_eq!(
            std::fs::read_dir(&staging).unwrap().count(),
            0,
            "staging dir not renamed into place"
        );

        let calls = crate::analysis::extract_calls(&out).unwrap();
        assert!(
            calls
                .iter()
                .any(|(src, dst)| src.contains("caller") && dst.contains("callee")),
            "caller->callee edge missing from {calls:?}"
        );
    }

    #[test]
    fn compile_crate_reports_build_failures() {
        let tmp = tempfile::tempdir().unwrap();
        let src = write_fixture_crate(tmp.path(), "broken", "0.1.0");
        std::fs::write(src.join("src/lib.rs"), "pub fn nope() -> u32 { \"str\" }\n").unwrap();
        let bc_root = tmp.path().join("bc");

        let err = compile_crate(
            "broken",
            "0.1.0",
            &src,
            &bc_root,
            &BuildOptions::with_toolchain(test_toolchain()),
        )
        .unwrap_err();
        assert!(matches!(err, Error::CompileFailed(_)), "{err}");
        assert!(
            !bc_root.join("broken-0.1.0").exists(),
            "no output dir on failure"
        );
    }

    fn bitcode_count(dir: &Path) -> usize {
        std::fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.path().extension().is_some_and(|x| x == "bc"))
            .count()
    }

    fn write_main(src: &Path, lib: Option<&str>) {
        let body = match lib {
            Some(lib) => format!("fn main() {{ println!(\"{{}}\", {lib}::caller(2)); }}\n"),
            None => "#[inline(never)]\nfn helper(x: u32) -> u32 { x.wrapping_mul(7) }\n\
                     fn main() { println!(\"{}\", helper(std::env::args().count() as u32)); }\n"
                .to_string(),
        };
        std::fs::write(src.join("src/main.rs"), body).unwrap();
    }

    #[test]
    fn attempts_follow_toolchain_order_then_unstable() {
        let mut o = BuildOptions {
            toolchains: vec!["a".into(), "b".into()],
            ..BuildOptions::default()
        };
        assert_eq!(o.attempts(), [("a", false), ("b", false)]);
        o.allow_unstable = true;
        assert_eq!(o.attempts(), [("a", false), ("b", false), ("b", true)]);
    }

    #[test]
    fn parse_targets_reads_lib_and_bins() {
        let doc = br#"{"packages":[{"manifest_path":"/x/Cargo.toml","targets":[
            {"kind":["proc-macro"],"name":"m"},
            {"kind":["bin"],"name":"tool"},
            {"kind":["example"],"name":"ex"},
            {"kind":["custom-build"],"name":"build-script-build"}]}]}"#;
        assert_eq!(
            parse_targets(doc, Path::new("/x")),
            Some(Targets {
                lib: true,
                bins: vec!["tool".to_string()]
            })
        );
        assert_eq!(parse_targets(br#"{"packages":[]}"#, Path::new("/x")), None);
        assert_eq!(parse_targets(b"not json", Path::new("/x")), None);
    }

    #[test]
    fn bins_are_built_as_well_as_the_lib() {
        let tmp = tempfile::tempdir().unwrap();
        let src = write_fixture_crate(tmp.path(), "painter_fixture", "0.1.0");
        write_main(&src, Some("painter_fixture"));
        let bc_root = tmp.path().join("bc");
        let out = bc_root.join("painter_fixture-0.1.0");

        let lib_only = BuildOptions::with_toolchain(test_toolchain());
        compile_crate("painter_fixture", "0.1.0", &src, &bc_root, &lib_only).unwrap();
        assert_eq!(bitcode_count(&out), 1);

        let with_bins = BuildOptions {
            bins: true,
            ..lib_only
        };
        compile_crate("painter_fixture", "0.1.0", &src, &bc_root, &with_bins).unwrap();
        assert_eq!(bitcode_count(&out), 2);
        let calls = crate::analysis::extract_calls(&out).unwrap();
        assert!(
            calls
                .iter()
                .any(|(src, dst)| src.contains("main") && dst.contains("painter_fixture::caller")),
            "bin -> lib edge missing from {calls:?}"
        );
    }

    #[test]
    fn bin_only_crate_needs_the_bins_option() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("bin_fixture-0.1.0");
        std::fs::create_dir_all(src.join("src")).unwrap();
        std::fs::write(
            src.join("Cargo.toml"),
            "[package]\nname = \"bin_fixture\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
        )
        .unwrap();
        write_main(&src, None);
        let bc_root = tmp.path().join("bc");

        let lib_only = BuildOptions::with_toolchain(test_toolchain());
        let err = compile_crate("bin_fixture", "0.1.0", &src, &bc_root, &lib_only).unwrap_err();
        assert!(err.to_string().contains("no library targets"), "{err}");

        let with_bins = BuildOptions {
            bins: true,
            ..lib_only
        };
        compile_crate("bin_fixture", "0.1.0", &src, &bc_root, &with_bins).unwrap();
        assert_eq!(bitcode_count(&bc_root.join("bin_fixture-0.1.0")), 1);
    }

    #[test]
    fn a_broken_bin_does_not_fail_a_crate_with_a_lib() {
        let tmp = tempfile::tempdir().unwrap();
        let src = write_fixture_crate(tmp.path(), "painter_fixture", "0.1.0");
        std::fs::write(src.join("src/main.rs"), "fn main() { nope() }\n").unwrap();
        let bc_root = tmp.path().join("bc");
        let opts = BuildOptions {
            bins: true,
            ..BuildOptions::with_toolchain(test_toolchain())
        };
        compile_crate("painter_fixture", "0.1.0", &src, &bc_root, &opts).unwrap();
        assert_eq!(bitcode_count(&bc_root.join("painter_fixture-0.1.0")), 1);
    }

    #[test]
    fn falls_back_to_the_next_toolchain() {
        let tmp = tempfile::tempdir().unwrap();
        let src = write_fixture_crate(tmp.path(), "painter_fixture", "0.1.0");
        let bc_root = tmp.path().join("bc");
        let opts = BuildOptions {
            toolchains: vec!["painter-no-such-toolchain".to_string(), test_toolchain()],
            ..BuildOptions::default()
        };
        compile_crate("painter_fixture", "0.1.0", &src, &bc_root, &opts).unwrap();
        assert_eq!(bitcode_count(&bc_root.join("painter_fixture-0.1.0")), 1);
    }

    #[test]
    fn unstable_features_need_allow_unstable() {
        let tmp = tempfile::tempdir().unwrap();
        let src = write_fixture_crate(tmp.path(), "painter_fixture", "0.1.0");
        let lib = std::fs::read_to_string(src.join("src/lib.rs")).unwrap();
        std::fs::write(
            src.join("src/lib.rs"),
            format!("#![feature(negative_impls)]\n{lib}"),
        )
        .unwrap();
        let bc_root = tmp.path().join("bc");

        let stable = BuildOptions::with_toolchain(test_toolchain());
        let err = compile_crate("painter_fixture", "0.1.0", &src, &bc_root, &stable).unwrap_err();
        assert!(matches!(err, Error::CompileFailed(_)), "{err}");

        let unstable = BuildOptions {
            allow_unstable: true,
            ..stable
        };
        compile_crate("painter_fixture", "0.1.0", &src, &bc_root, &unstable).unwrap();
        assert_eq!(bitcode_count(&bc_root.join("painter_fixture-0.1.0")), 1);
    }

    #[test]
    fn clean_fails_outside_a_cargo_project() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(matches!(
            clean(tmp.path(), &test_toolchain()),
            Err(Error::CleanFailure(_))
        ));
    }
}
