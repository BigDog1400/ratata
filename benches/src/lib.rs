//! Real 90-day saturation seeder (`12M` events, `500k` persons, `5k` groups), sustained
//! child-process burst & 9-endpoint dashboard query benchmark harness, and strict SLA gate
//! evaluator for Ratata (`Feature #12`).
//!
//! `#[global_allocator]` (`mimalloc::MiMalloc`) is defined STRICTLY in `src/main.rs` and NEVER
//! in this library crate so integration tests and downstream consumers never hit duplicate
//! allocator linker errors.

#![forbid(unsafe_code)]

pub mod burst;
pub mod report;
pub mod seeder;
