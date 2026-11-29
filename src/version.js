/**
 * The plugin version, in one place.
 *
 * `package.json` cannot be imported from an ESM bundle without an import
 * assertion, and the settings card ships as a plain module with no JSON loader,
 * so the value lives here and the release script keeps it in step.
 * `test/version.test.js` fails the suite when this drifts from package.json.
 * @module dsh-wechat-remote/version
 */
export const PLUGIN_VERSION = '0.4.0'
