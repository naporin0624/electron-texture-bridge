//! Collection of the sender list that the C++ discovery bridges report one
//! sender at a time, so no serialisation format crosses the FFI.

use std::ffi::{c_char, c_void, CStr};

/// Information about an available texture sender (Syphon server / Spout sender).
#[derive(Debug, Clone, PartialEq)]
pub struct SenderInfo {
    pub name: String,
    pub app_name: Option<String>,
    pub uuid: Option<String>,
}

/// Called by a C++ bridge once per sender; a null field means it has none.
pub type VisitSender = unsafe extern "C" fn(
    ctx: *mut c_void,
    name: *const c_char,
    app_name: *const c_char,
    uuid: *const c_char,
);

type Visited = Vec<Result<SenderInfo, String>>;

/// Runs `list` with a visitor and returns every sender it reported, or the
/// first sender that could not be read.
pub fn collect_senders(
    list: impl FnOnce(VisitSender, *mut c_void),
) -> Result<Vec<SenderInfo>, String> {
    let mut visited: Visited = Vec::new();
    list(visit_sender, (&mut visited as *mut Visited).cast());
    visited.into_iter().collect()
}

unsafe extern "C" fn visit_sender(
    ctx: *mut c_void,
    name: *const c_char,
    app_name: *const c_char,
    uuid: *const c_char,
) {
    let visited = &mut *ctx.cast::<Visited>();
    visited.push(read_sender(as_text(name), as_text(app_name), as_text(uuid)));
}

/// A bridge's string for the duration of the visit; null means absent.
unsafe fn as_text<'a>(text: *const c_char) -> Option<&'a CStr> {
    (!text.is_null()).then(|| CStr::from_ptr(text))
}

fn read_sender(
    name: Option<&CStr>,
    app_name: Option<&CStr>,
    uuid: Option<&CStr>,
) -> Result<SenderInfo, String> {
    let name = read_text(name)?.ok_or_else(|| "Missing 'name' field in sender info".to_string())?;
    Ok(SenderInfo {
        name,
        app_name: read_text(app_name)?,
        uuid: read_text(uuid)?,
    })
}

fn read_text(text: Option<&CStr>) -> Result<Option<String>, String> {
    text.map(|t| {
        t.to_str()
            .map(str::to_owned)
            .map_err(|e| format!("sender info is not UTF-8: {e}"))
    })
    .transpose()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::ptr::null;

    struct Reported<'a> {
        name: Option<&'a [u8]>,
        app_name: Option<&'a [u8]>,
        uuid: Option<&'a [u8]>,
    }

    const fn named(name: &[u8]) -> Reported<'_> {
        Reported {
            name: Some(name),
            app_name: None,
            uuid: None,
        }
    }

    fn c_string(bytes: Option<&[u8]>) -> Option<CString> {
        bytes.map(|b| CString::new(b).expect("no interior NUL"))
    }

    fn as_ptr(text: &Option<CString>) -> *const c_char {
        text.as_ref().map_or(null(), |t| t.as_ptr())
    }

    // Stands in for a C++ bridge: reports each sender through the visitor.
    fn collect(reported: &[Reported]) -> Result<Vec<SenderInfo>, String> {
        collect_senders(|visit, ctx| {
            for sender in reported {
                let (name, app_name, uuid) = (
                    c_string(sender.name),
                    c_string(sender.app_name),
                    c_string(sender.uuid),
                );
                unsafe { visit(ctx, as_ptr(&name), as_ptr(&app_name), as_ptr(&uuid)) };
            }
        })
    }

    #[test]
    fn a_sender_with_every_field_keeps_them_all() {
        let result = collect(&[Reported {
            name: Some(b"VJ"),
            app_name: Some(b"Resolume"),
            uuid: Some(b"abc-123"),
        }])
        .unwrap();
        assert_eq!(
            result,
            vec![SenderInfo {
                name: "VJ".into(),
                app_name: Some("Resolume".into()),
                uuid: Some("abc-123".into()),
            }]
        );
    }

    #[test]
    fn senders_keep_the_order_they_were_reported_in() {
        let result = collect(&[named(b"A"), named(b"B")]).unwrap();
        let names: Vec<_> = result.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["A", "B"]);
    }

    #[test]
    fn a_null_app_name_and_uuid_become_none() {
        let result = collect(&[named(b"VJ")]).unwrap();
        assert_eq!(result[0].app_name, None);
        assert_eq!(result[0].uuid, None);
    }

    #[test]
    fn an_empty_list_is_empty() {
        assert_eq!(collect(&[]).unwrap(), vec![]);
    }

    #[test]
    fn quotes_and_backslashes_in_a_name_pass_through_unchanged() {
        let result = collect(&[named(br#"My "VJ" \ App"#)]).unwrap();
        assert_eq!(result[0].name, r#"My "VJ" \ App"#);
    }

    #[test]
    fn an_empty_name_is_kept() {
        assert_eq!(collect(&[named(b"")]).unwrap()[0].name, "");
    }

    #[test]
    fn a_null_name_is_an_error() {
        let result = collect(&[Reported {
            name: None,
            app_name: Some(b"App"),
            uuid: None,
        }]);
        assert_eq!(
            result,
            Err("Missing 'name' field in sender info".to_string())
        );
    }

    #[test]
    fn a_name_that_is_not_utf8_is_an_error() {
        let error = collect(&[named(b"VJ"), named(b"\xff")]).unwrap_err();
        assert!(
            error.starts_with("sender info is not UTF-8"),
            "got: {error}"
        );
    }

    #[test]
    fn an_app_name_that_is_not_utf8_is_an_error() {
        let result = collect(&[Reported {
            name: Some(b"VJ"),
            app_name: Some(b"\xfe"),
            uuid: None,
        }]);
        assert!(result.is_err());
    }

    #[test]
    fn a_uuid_that_is_not_utf8_is_an_error() {
        let result = collect(&[Reported {
            name: Some(b"VJ"),
            app_name: None,
            uuid: Some(b"\xfe"),
        }]);
        assert!(result.is_err());
    }
}
