//! Check explicit module references in production Rust, including root re-exports.
//! This follows source paths, not macro expansion or compiler name resolution.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};
use syn::{
    Attribute, Item, UseTree,
    visit::{self, Visit},
};

type Graph = BTreeMap<String, BTreeSet<String>>;

fn production(attrs: &[Attribute]) -> bool {
    !attrs.iter().any(|a| {
        a.path().is_ident("cfg") && a.parse_args::<syn::Ident>().is_ok_and(|id| id == "test")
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
    dir: PathBuf,
    depth: usize,
    edges: BTreeSet<String>,
}

impl References<'_> {
    fn record(&mut self, path: &[String]) {
        let parents = path.iter().take_while(|s| *s == "super").count();
        let index = if path.first().is_some_and(|s| s == "crate") {
            1
        } else if parents == self.depth {
            parents
        } else {
            return;
        };
        if let Some(target) = path.get(index).and_then(|name| self.root.get(name)) {
            self.edges.insert(target.clone());
        }
    }
}
impl<'ast> Visit<'ast> for References<'_> {
    fn visit_item_mod(&mut self, m: &'ast syn::ItemMod) {
        if !production(&m.attrs) {
            return;
        }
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
    fn visit_item_fn(&mut self, f: &'ast syn::ItemFn) {
        if production(&f.attrs) {
            visit::visit_item_fn(self, f)
        }
    }
    fn visit_item_impl(&mut self, item: &'ast syn::ItemImpl) {
        if production(&item.attrs) {
            visit::visit_item_impl(self, item)
        }
    }
    fn visit_impl_item_fn(&mut self, method: &'ast syn::ImplItemFn) {
        if production(&method.attrs) {
            visit::visit_impl_item_fn(self, method)
        }
    }
    fn visit_item_use(&mut self, u: &'ast syn::ItemUse) {
        if production(&u.attrs) {
            imports(&u.tree, &mut vec![], &mut |path, _| self.record(path))
        }
    }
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
    for item in &lib.items {
        if let Item::Use(u) = item
            && production(&u.attrs)
        {
            imports(&u.tree, &mut vec![], &mut |path, name| {
                let path = match path {
                    [first, rest @ ..] if first == "crate" => rest,
                    _ => path,
                };
                if let Some(owner) = path.first().and_then(|m| root.get(m)).cloned() {
                    assert_ne!(
                        name, "*",
                        "name crate root exports so their dependencies can be traced"
                    );
                    root.insert(name.into(), owner);
                }
            })
        }
    }
    modules
        .into_iter()
        .map(|m| {
            let name = m.ident.to_string();
            let mut refs = References {
                root: &root,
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

#[test]
fn production_modules_are_acyclic() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let graph = graph(&dir, &source(&dir.join("lib.rs")));
    let mut done = BTreeSet::new();
    for node in graph.keys() {
        check(&graph, node, &mut vec![], &mut done)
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
