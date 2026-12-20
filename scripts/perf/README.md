# Performance Benchmarking Guide

Guide for running, interpreting, and comparing performance benchmarks for `StellarCred` using scripts in `perf/` and `scripts/perf/`.

## Directory Layout

- `perf/` — Benchmark scenarios, fixtures, profiles, and baseline snapshots.
- `scripts/perf/` — Runner, aggregator, and comparison entry points invoked locally or in CI.

Verify exact filenames and CLI flags in `perf/` and `scripts/perf/` before editing runners, since benchmark scripts can evolve independently of core contracts.

## Running Benchmarks

List available scripts and run a baseline measurement from the repository root:

```bash
ls -la perf scripts/perf