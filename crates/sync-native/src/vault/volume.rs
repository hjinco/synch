//! Free space available to the current user on the volume hosting a directory.
use super::*;
use sync_resources::disk::Volume;

#[cfg(unix)]
pub(crate) fn volume(dir: &Path) -> Result<Volume> {
    use std::os::unix::fs::MetadataExt;
    let dir = fs::File::open(dir)?;
    let info = rustix::fs::fstatvfs(&dir).map_err(io::Error::from)?;
    Ok(Volume {
        id: dir.metadata()?.dev(),
        available: info.f_bavail.saturating_mul(info.f_frsize),
    })
}

#[cfg(windows)]
pub(crate) fn volume(dir: &Path) -> Result<Volume> {
    use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let handle = winapi_util::Handle::from_path_any(dir)?;
    let id = winapi_util::file::information(&handle)?.volume_serial_number();
    let path: Vec<_> = dir.join("").as_os_str().encode_wide().chain([0]).collect();
    let mut available = 0;
    // SAFETY: path is NUL-terminated and available is writable for this call.
    if unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut available, null_mut(), null_mut()) } == 0 {
        return Err(io::Error::last_os_error().into());
    }
    Ok(Volume { id, available })
}
