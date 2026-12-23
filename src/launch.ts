#!/usr/bin/env node
import { launchMain } from "./service/lifecycle.js";

launchMain().then(
  () => {
    console.log("Teto is running.");
    process.exit(0);
  },
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
