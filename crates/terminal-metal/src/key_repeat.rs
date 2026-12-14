//! A key that is held repeats, as in every terminal.
//!
//! macOS gives an app its menu of accents instead unless the app says
//! otherwise, and holding `j` in vim then moves by one line. What is said here
//! counts last of all: a person who wants the menu has it back with
//! `defaults write app.tethra.desktop ApplePressAndHoldEnabled -bool true`.

use objc2::runtime::AnyObject;
use objc2_foundation::{NSDictionary, NSNumber, NSUserDefaults, ns_string};

pub fn register() {
    let off = NSNumber::new_bool(false);
    let value: &AnyObject = off.as_ref();
    let defaults = NSDictionary::from_slices(&[ns_string!("ApplePressAndHoldEnabled")], &[value]);
    // SAFETY: the dictionary goes from strings to a number, which is what
    // registered defaults are made of.
    unsafe { NSUserDefaults::standardUserDefaults().registerDefaults(&defaults) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_foundation::NSRegistrationDomain;

    #[test]
    fn a_held_key_repeats_where_nothing_else_is_set() {
        register();
        // Only the last place that is looked at: what this Mac's owner has set
        // is nobody's business here.
        // SAFETY: a constant of Foundation.
        let domain = unsafe { NSRegistrationDomain };
        let registered = NSUserDefaults::standardUserDefaults().volatileDomainForName(domain);
        let held = registered
            .objectForKey(ns_string!("ApplePressAndHoldEnabled"))
            .expect("registered");
        assert!(!held.downcast_ref::<NSNumber>().expect("a number").as_bool());
    }
}
