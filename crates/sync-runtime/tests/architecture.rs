//! Check explicit module references in production Rust, including root re-exports.
//! This follows source paths, not macro expansion or compiler name resolution.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
};
use syn::{
    Attribute, Item, UseTree,
    visit::{self, Visit},
};

type Graph = BTreeMap<String, BTreeSet<String>>;

// The runtime handles public lifecycle commands. Only the adapter and command
// entry points above it should need to know about both platform and session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Layer {
    Foundation,
    Domain,
    Local,
    Driver,
    Session,
    History,
    Runtime,
    Ports,
    Adapter,
}

fn layer(module: &str) -> Layer {
    match module {
        "execution" => Layer::Foundation,
        "conflict" => Layer::Domain,
        "local" | "recovery" => Layer::Local,
        "driver" => Layer::Driver,
        "session" => Layer::Session,
        "history" => Layer::History,
        "runtime" => Layer::Runtime,
        "ports" => Layer::Ports,
        "transfer" | "command" | "analysis" => Layer::Adapter,
        _ => panic!("assign production module `{module}` to a layer in tests/architecture.rs"),
    }
}

fn check_layers(graph: &Graph) {
    for (module, dependencies) in graph {
        let from = layer(module);
        for dependency in dependencies {
            let to = layer(dependency);
            assert!(
                to <= from,
                "forbidden dependency: {module} ({from:?}) -> {dependency} ({to:?})"
            );
        }
    }
}

fn production(attrs: &[Attribute]) -> bool {
    !attrs.iter().any(|a| {
        a.path().is_ident("test")
            || (a.path().is_ident("cfg")
                && a.parse_args::<syn::Ident>().is_ok_and(|id| id == "test"))
    })
}

fn source(file: &Path) -> syn::File {
    let text = fs::read_to_string(file).unwrap_or_else(|e| panic!("{}: {e}", file.display()));
    syn::parse_file(&text).unwrap_or_else(|e| panic!("{}: {e}", file.display()))
}

// Keep both the original path and the exported name for grouped and renamed imports.
fn imports(tree: &UseTree, path: &mut Vec<String>, emit: &mut impl FnMut(&[String], &str)) {
    match tree {
        UseTree::Path(p) => {
            path.push(p.ident.to_string());
            imports(&p.tree, path, emit);
            path.pop();
        }
        UseTree::Group(g) => {
            for t in &g.items {
                imports(t, path, emit)
            }
        }
        UseTree::Name(n) => {
            path.push(n.ident.to_string());
            emit(path, &n.ident.to_string());
            path.pop();
        }
        UseTree::Rename(r) => {
            path.push(r.ident.to_string());
            emit(path, &r.rename.to_string());
            path.pop();
        }
        UseTree::Glob(_) => emit(path, "*"),
    }
}

struct References<'a> {
    root: &'a BTreeMap<String, String>,
    scope: &'a [&'a str],
    dir: PathBuf,
    depth: usize,
    edges: BTreeSet<String>,
}

// Resolve an explicit path back to the module being checked. A relative
// path may climb above the scope and descend through its name again.
fn scoped_path<'a>(path: &'a [String], scope: &[&str], depth: usize) -> Option<&'a [String]> {
    let (rest, back) = match path {
        [first, rest @ ..] if first == "crate" => (rest, scope.len()),
        [first, rest @ ..] if first == "self" && depth == 0 => return Some(rest),
        _ => {
            let up = path.iter().take_while(|s| *s == "super").count();
            (&path[up..], up.checked_sub(depth)?)
        }
    };
    let expected = &scope[scope.len().checked_sub(back)?..];
    let (prefix, tail) = rest.split_at_checked(back)?;
    (prefix == expected).then_some(tail)
}

impl References<'_> {
    fn record(&mut self, path: &[String]) {
        let Some(relative) = scoped_path(path, self.scope, self.depth) else {
            return;
        };
        assert!(
            !self.scope.is_empty() || relative.first().is_some_and(|name| name != "self"),
            "name crate root imports in {} so their dependencies can be traced",
            self.dir.display()
        );
        if let Some(target) = relative.first().and_then(|name| self.root.get(name)) {
            self.edges.insert(target.clone());
        }
    }
}

impl<'ast> Visit<'ast> for References<'_> {
    fn visit_item(&mut self, item: &'ast Item) {
        let attrs = match item {
            Item::Const(item) => &item.attrs,
            Item::Enum(item) => &item.attrs,
            Item::ExternCrate(item) => &item.attrs,
            Item::Fn(item) => &item.attrs,
            Item::ForeignMod(item) => &item.attrs,
            Item::Impl(item) => &item.attrs,
            Item::Macro(item) => &item.attrs,
            Item::Mod(item) => &item.attrs,
            Item::Static(item) => &item.attrs,
            Item::Struct(item) => &item.attrs,
            Item::Trait(item) => &item.attrs,
            Item::TraitAlias(item) => &item.attrs,
            Item::Type(item) => &item.attrs,
            Item::Union(item) => &item.attrs,
            Item::Use(item) => &item.attrs,
            _ => return visit::visit_item(self, item),
        };
        if production(attrs) {
            visit::visit_item(self, item)
        }
    }
    fn visit_item_mod(&mut self, m: &'ast syn::ItemMod) {
        let dir = self.dir.join(m.ident.to_string());
        let parent = std::mem::replace(&mut self.dir, dir);
        self.depth += 1;
        if m.content.is_some() {
            visit::visit_item_mod(self, m)
        } else {
            let flat = self.dir.with_extension("rs");
            let file = if flat.exists() {
                flat
            } else {
                self.dir.join("mod.rs")
            };
            self.visit_file(&source(&file));
        }
        self.depth -= 1;
        self.dir = parent;
    }
    fn visit_impl_item_fn(&mut self, method: &'ast syn::ImplItemFn) {
        if production(&method.attrs) {
            visit::visit_impl_item_fn(self, method)
        }
    }
    fn visit_item_use(&mut self, u: &'ast syn::ItemUse) {
        imports(&u.tree, &mut vec![], &mut |path, _| self.record(path))
    }
    // A visibility such as pub(crate) names a scope, not a dependency.
    fn visit_visibility(&mut self, _: &'ast syn::Visibility) {}
    fn visit_path(&mut self, p: &'ast syn::Path) {
        self.record(
            &p.segments
                .iter()
                .map(|s| s.ident.to_string())
                .collect::<Vec<_>>(),
        );
        visit::visit_path(self, p)
    }
}

fn graph(dir: &Path, lib: &syn::File) -> Graph {
    graph_at(dir, lib, &[])
}

fn graph_at(dir: &Path, lib: &syn::File, scope: &[&str]) -> Graph {
    let mut root = BTreeMap::new();
    let mut modules = vec![];
    for item in &lib.items {
        if let Item::Mod(m) = item
            && production(&m.attrs)
        {
            let name = m.ident.to_string();
            root.insert(name.clone(), name);
            modules.push(m);
        }
    }
    let mut exports = Vec::new();
    for item in &lib.items {
        if let Item::Use(u) = item
            && production(&u.attrs)
        {
            imports(&u.tree, &mut vec![], &mut |path, name| {
                if let Some([first, ..]) = scoped_path(path, scope, 0) {
                    exports.push((first.clone(), name.to_owned()));
                }
            })
        }
    }
    // Root aliases may refer to other exports declared later in lib.rs.
    loop {
        let known = root.len();
        for (first, name) in &exports {
            if let Some(owner) = root.get(first).cloned() {
                assert_ne!(
                    name, "*",
                    "name crate root exports so their dependencies can be traced"
                );
                root.entry(name.clone()).or_insert(owner);
            }
        }
        if root.len() == known {
            break;
        }
    }
    modules
        .into_iter()
        .map(|m| {
            let name = m.ident.to_string();
            let mut refs = References {
                root: &root,
                scope,
                dir: dir.into(),
                depth: 0,
                edges: BTreeSet::new(),
            };
            refs.visit_item_mod(m);
            refs.edges.remove(&name);
            (name, refs.edges)
        })
        .collect()
}

fn check<'a>(
    graph: &'a Graph,
    node: &'a str,
    stack: &mut Vec<&'a str>,
    done: &mut BTreeSet<&'a str>,
) {
    if done.contains(node) {
        return;
    }
    if let Some(i) = stack.iter().position(|&n| n == node) {
        panic!("module cycle: {} -> {node}", stack[i..].join(" -> "));
    }
    stack.push(node);
    for next in &graph[node] {
        check(graph, next, stack, done)
    }
    stack.pop();
    done.insert(node);
}

fn production_graph() -> &'static Graph {
    static PRODUCTION: OnceLock<Graph> = OnceLock::new();
    PRODUCTION.get_or_init(|| {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        graph(&dir, &source(&dir.join("lib.rs")))
    })
}

#[test]
fn production_modules_respect_dependency_layers() {
    check_layers(production_graph());
}

#[test]
fn scheduling_and_connection_lifetimes_leave_writer_selection_to_the_protocol_adapter() {
    // Management code may expose the negotiated protocol for diagnostics.
    // Branching on it here could select a new writer for an admitted batch.
    struct Boundary<'a>(&'a str);
    impl<'ast> Visit<'ast> for Boundary<'_> {
        fn visit_ident(&mut self, ident: &'ast syn::Ident) {
            assert!(
                !matches!(
                    ident.to_string().as_str(),
                    "V2" | "V3" | "push_legacy" | "pull_legacy" | "push_v2" | "pull_v3"
                ),
                "version-specific dispatch in {} via {ident}",
                self.0
            );
        }
    }
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    for name in [
        "transfer/driver.rs",
        "driver.rs",
        "driver/runner.rs",
        "driver/connection.rs",
        "driver/drain.rs",
        "session.rs",
        "runtime.rs",
        "runtime/scan.rs",
        "runtime/periodic.rs",
        "runtime/connection.rs",
        "transfer/isolated.rs",
        "transfer/replica.rs",
    ] {
        Boundary(name).visit_file(&source(&dir.join(name)));
    }
}

#[test]
fn production_modules_are_acyclic() {
    let graph = production_graph();
    let mut done = BTreeSet::new();
    for node in graph.keys() {
        check(graph, node, &mut vec![], &mut done)
    }
}

#[test]
#[should_panic(expected = "module cycle: a -> b -> c -> a")]
fn detects_indirect_cycles_through_reexports() {
    let lib = syn::parse_file(
        "
        pub use a::{Thing as Alias};
        mod a { use crate::{b::Thing}; #[cfg(test)] mod missing; }
        mod b { type T = crate::c::Thing; }
        mod c { mod inner { use super::super::Alias; } }
    ",
    )
    .unwrap();
    check(
        &graph(Path::new("."), &lib),
        "a",
        &mut vec![],
        &mut BTreeSet::new(),
    );
}

#[test]
fn test_helpers_do_not_create_production_edges() {
    let lib = syn::parse_file(
        "
        mod a {
            #[cfg(test)] use crate::b::Helper;
            #[test] fn exercise() { crate::b::run(); }
            #[cfg(test)] type Fixture = crate::b::Helper;
            #[cfg(test)] struct TestState(crate::b::Helper);
            impl A { #[cfg(test)] fn fixture() -> crate::b::Helper { todo!() } }
        }
        mod b { use crate::a::A; }
    ",
    )
    .unwrap();
    let graph = graph(Path::new("."), &lib);
    assert!(graph["a"].is_empty());
    assert!(graph["b"].contains("a"));
}

fn verify_layers(code: &str) {
    let lib = syn::parse_file(code).unwrap();
    check_layers(&graph(Path::new("."), &lib));
}

#[test]
#[should_panic(expected = "forbidden dependency: conflict (Domain) -> runtime (Runtime)")]
fn rejects_an_acyclic_upward_dependency_through_a_root_alias() {
    verify_layers(
        "
        pub use RootEngine as Engine;
        pub use self::runtime::{SyncRuntime as RootEngine};
        mod runtime { pub struct SyncRuntime; }
        mod conflict { mod inner { use super::super::Engine; } }
    ",
    );
}

fn independent(graph: &Graph, a: &str, b: &str) {
    for (from, to) in [(a, b), (b, a)] {
        assert!(
            !graph[from].contains(to),
            "forbidden dependency: {from} -> {to}"
        );
    }
}

#[test]
fn transfer_workflows_cannot_call_each_other_directly() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    for (scope, a, b) in [
        (&["transfer"][..], "v2", "v3"),
        (&["transfer", "v2"][..], "pull", "push"),
        (&["transfer", "v3", "queue"][..], "pull", "push"),
    ] {
        let dir = src.join(scope.join("/"));
        independent(
            &graph_at(&dir, &source(&dir.with_extension("rs")), scope),
            a,
            b,
        );
    }
}

#[test]
fn nested_boundaries_resolve_absolute_and_relative_sibling_imports() {
    let code = syn::parse_file(
        "
        mod pull { use crate::transfer::v2::push::Task; }
        mod push { mod inner { use super::super::pull; } }
        pub use crate::transfer::v2::pull::Entry as Alias;
        mod caller { use super::Alias; }
        mod nested { use super::super::v2::push; }
        mod other { use crate::transfer::v3::pull; }
    ",
    )
    .unwrap();
    let graph = graph_at(Path::new("."), &code, &["transfer", "v2"]);
    assert!(graph["pull"].contains("push"));
    assert!(graph["push"].contains("pull"));
    assert!(graph["caller"].contains("pull"));
    assert!(graph["nested"].contains("push"));
    assert!(graph["other"].is_empty());
}

#[test]
#[should_panic(expected = "assign production module `new_module` to a layer")]
fn a_new_module_needs_a_layer_even_without_edges() {
    verify_layers("mod new_module {}");
}

#[test]
#[should_panic(expected = "name crate root imports")]
fn a_root_glob_cannot_hide_a_dependency() {
    verify_layers("mod conflict { use crate::*; }");
}
