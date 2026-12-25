// Static guest init for the KVM boot test.
use std::fs;
use std::io::{self, Write};
use std::process::Command;

extern "C" {
    fn reboot(cmd: i32) -> i32;
    fn mount(
        source: *const std::ffi::c_char,
        target: *const std::ffi::c_char,
        filesystem: *const std::ffi::c_char,
        flags: std::ffi::c_ulong,
        data: *const std::ffi::c_void,
    ) -> i32;
}

const REBOOT_RESTART: i32 = 0x0123_4567;
const EROFS: i32 = 30;
const SERIAL_DRAIN: std::time::Duration = std::time::Duration::from_millis(100);

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some("check-child".as_ref()) {
        assert!(std::process::id() > 1);
        return;
    }
    if let Err(err) = verify_guest() {
        eprintln!("beavory guest check failed: {err}");
    } else {
        println!("BEAVORY_MICROVM_BOOT_OK");
    }
    io::stdout().flush().unwrap();
    if std::path::Path::new("/hold").exists() {
        loop {
            std::thread::park();
        }
    }
    // Allow Firecracker's serial device to drain before it handles the reset.
    std::thread::sleep(SERIAL_DRAIN);
    unsafe { reboot(REBOOT_RESTART) };
}

fn verify_guest() -> io::Result<()> {
    assert_eq!(std::process::id(), 1);
    let blocked = fs::write("/rootfs-canary", "guest").unwrap_err();
    assert_eq!(blocked.raw_os_error(), Some(EROFS));
    if unsafe {
        mount(
            c"sysfs".as_ptr(),
            c"/sys".as_ptr(),
            c"sysfs".as_ptr(),
            0,
            std::ptr::null(),
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    let network = fs::read_dir("/sys/class/net")?.collect::<io::Result<Vec<_>>>()?;
    assert_eq!(network.len(), 1);
    assert_eq!(network[0].file_name(), "lo");
    // Start a guest process independently of PID 1.
    assert!(Command::new("/sbin/init")
        .arg("check-child")
        .status()?
        .success());
    Ok(())
}
