#!/usr/bin/env node

import { createEmulatorControllerFromEnvironment } from '../src/device/emulator-config.js';

console.log(JSON.stringify(await createEmulatorControllerFromEnvironment().start(), null, 2));
