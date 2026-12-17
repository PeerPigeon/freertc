// Preload (node --import): os.networkInterfaces() throws, as in some sandboxes, and every call is
// counted in $IFACE_CALLS_FILE. For test/node-interfaces.test.js.
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync } from 'node:fs';

os.networkInterfaces = function networkInterfaces() {
  if (process.env.IFACE_CALLS_FILE) appendFileSync(process.env.IFACE_CALLS_FILE, 'call\n');
  const error = new Error('uv_interface_addresses returned Unknown system error 1');
  error.code = 'ERR_SYSTEM_ERROR';
  throw error;
};
syncBuiltinESMExports();
