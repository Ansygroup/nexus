#!/usr/bin/env node
// Capability entrypoint for manifest.validate. Contract: node capability-entry-validate.mjs INPUT.json OUTPUT.json
// INPUT: {"manifest": <object>}  OUTPUT: {schema_id, valid, error_count, errors} (errors capped at 20)
// Fully offline: validates against services/core/contracts/capability-manifest.schema.json using lib/jsonschema.mjs
// (parity-tested against the Python jsonschema reference). No network, no project code is run.
import fs from 'node:fs';
import { validateAgainst } from './lib/jsonschema.mjs';
const [inp, outp] = process.argv.slice(2);
if (!inp || !outp) { console.error('usage: capability-entry-validate.mjs INPUT.json OUTPUT.json'); process.exit(2); }
const input = JSON.parse(fs.readFileSync(inp, 'utf8'));
if (input.manifest === null || typeof input.manifest !== 'object' || Array.isArray(input.manifest)) { console.error('input.manifest must be an object'); process.exit(3); }
const schema = JSON.parse(fs.readFileSync(new URL('../core/contracts/capability-manifest.schema.json', import.meta.url), 'utf8'));
const errors = validateAgainst(schema, input.manifest);
const out = { schema_id: schema.$id, valid: errors.length === 0, error_count: errors.length, errors: errors.slice(0, 20) };
fs.writeFileSync(outp, JSON.stringify(out, null, 2));
