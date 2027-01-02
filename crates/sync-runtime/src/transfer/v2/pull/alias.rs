/// Both paths already name the same physical file. Change the spelling one
/// component at a time without unlinking the file, and without implicitly
/// changing the paths of a directory's siblings. Returns the resulting path.
///
/// `only_child` reports whether a path is the sole entry of its parent folder.
/// `rename` changes the spelling of exactly one existing path.
pub async fn respell<E>(
    old: &str,
    new: &str,
    mut only_child: impl AsyncFnMut(&str) -> Result<bool, E>,
    mut rename: impl AsyncFnMut(&str, &str) -> Result<(), E>,
) -> Result<String, E> {
    let mut source: Vec<String> = old.split('/').map(str::to_owned).collect();
    let destination: Vec<&str> = new.split('/').collect();
    if source.len() != destination.len() {
        return Ok(old.into());
    }
    let Some(first_difference) = source.iter().zip(&destination).position(|(a, b)| a != b) else {
        return Ok(old.into());
    };
    // Renaming a folder that holds only this file cannot move a sibling.
    let mut first_movable = source.len() - 1;
    while first_movable > first_difference
        && only_child(&source[..=first_movable].join("/")).await?
    {
        first_movable -= 1;
    }
    for index in first_movable..source.len() {
        let name = destination[index];
        // A normalization-insensitive filesystem can expose equivalent Unicode
        // spellings that the host's rename API nevertheless rejects as occupied.
        if source[index] == name || source[index].to_lowercase() != name.to_lowercase() {
            continue;
        }
        let from = source[..=index].join("/");
        source[index] = name.to_owned();
        rename(&from, &source[..=index].join("/")).await?;
    }
    Ok(source.join("/"))
}

#[cfg(test)]
mod tests {
    use super::respell;
    use futures_util::FutureExt;
    use std::cell::RefCell;

    fn run(old: &str, new: &str, only: &[&str]) -> (String, Vec<(String, String)>) {
        let renames = RefCell::new(vec![]);
        let path = respell::<()>(
            old,
            new,
            async |path| Ok(only.contains(&path)),
            async |from, to| {
                renames.borrow_mut().push((from.into(), to.into()));
                Ok(())
            },
        )
        .now_or_never()
        .unwrap()
        .unwrap();
        (path, renames.into_inner())
    }

    #[test]
    fn renames_only_the_file_when_its_folder_has_siblings() {
        let (path, renames) = run("Notes/a.md", "notes/A.md", &[]);
        // The folder keeps its spelling, so siblings keep their paths.
        assert_eq!(path, "Notes/A.md");
        assert_eq!(renames, [("Notes/a.md".into(), "Notes/A.md".into())]);
    }

    #[test]
    fn renames_folders_that_hold_only_this_file() {
        let (path, renames) = run("Notes/a.md", "notes/A.md", &["Notes/a.md"]);
        assert_eq!(path, "notes/A.md");
        assert_eq!(
            renames,
            [
                ("Notes".into(), "notes".into()),
                ("notes/a.md".into(), "notes/A.md".into()),
            ]
        );
    }

    #[test]
    fn keeps_paths_that_are_not_case_aliases() {
        assert_eq!(run("a/b.md", "a/b.md", &[]), ("a/b.md".into(), vec![]));
        assert_eq!(run("a/b.md", "a/b/c.md", &[]), ("a/b.md".into(), vec![]));
        // A Unicode normalization alias is not renamed through the host API.
        let (path, renames) = run("caf\u{e9}.md", "cafe\u{301}.md", &[]);
        assert_eq!((path.as_str(), renames.len()), ("caf\u{e9}.md", 0));
    }
}
