// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

mod address;
mod blocks;
mod capture;
mod context;
mod ffi;
mod gesture;
mod microphone;
mod policy;
pub mod privacy;
mod read_stops;
mod request;
mod screen;
mod semantic;

mod source_window;

pub mod source;

mod terminal_box;
mod viewport;
mod walk;
mod words;

#[cfg(test)]
mod allocation_tests;
