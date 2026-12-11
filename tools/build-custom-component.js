/**
 * Builds one custom component the way the Claspo editor takes it: one bundle that a sandboxed frame runs,
 * and the component's manifest as JSON. Run from the repository's root, with the component's folder:
 *
 *   npm run build:custom -- src/SnowWheelGameComponent
 *
 * The folder is named after the component's class and holds `<Name>Component.js`, which imports its
 * manifest, as every component in `src/` does. The bundle sets `window.clComponentClass_<Name>Component`,
 * which the frame looks the class up by. The manifest is taken out of the built bundle in a sandbox, so it
 * is exactly what the class carries; one that holds a function is refused, because the cabinet stores the
 * manifest as JSON. Writes `out/custom/<Name>Component/<Name>Component.js` and
 * `<Name>Component.manifest.json`, then prints what it wrote as JSON.
 */
const fs = require('node:fs');
const path = require('node:path');
const webpack = require('webpack');
const {JSDOM} = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const OUTPUT_ROOT = path.join(ROOT, 'out', 'custom');
const BUNDLE_VARIABLE = '__claspoCustomComponent';
const CLASS_NAME = /^[A-Z][A-Za-z0-9]*Component$/;
// what the cabinet stores: the manifest up to 256 KB, the bundle up to 2 MB
const MAX_MANIFEST_BYTES = 262_144;
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;

function findEntry(componentDir) {
  const className = path.basename(componentDir);
  const entry = path.join(componentDir, `${className}.js`);

  if (!CLASS_NAME.test(className)) {
    throw new Error(`${className}: a component's folder is named after its class, a capital letter first and Component last`);
  }

  if (!fs.existsSync(entry)) {
    throw new Error(`${componentDir} must hold ${className}.js, the component's class`);
  }

  return {className, entry};
}

function bundle(entry, className) {
  const outputDir = path.join(OUTPUT_ROOT, className);
  const config = {
    mode: 'production',
    devtool: false,
    // readable on purpose: a custom component's errors are read in the frame's console
    optimization: {minimize: false},
    entry,
    output: {
      path: outputDir,
      filename: `${className}.js`,
      library: {name: BUNDLE_VARIABLE, type: 'var'},
    },
    resolve: {
      extensions: ['.js'],
    },
    module: {
      rules: [
        {
          // the same Babel setup as webpack.config.js, which builds the components in src/
          test: /\.js$/,
          exclude: /node_modules/,
          use: {
            loader: 'babel-loader',
            options: {
              presets: ['@babel/preset-env'],
              plugins: [
                '@babel/plugin-transform-class-properties',
                path.join(ROOT, 'babel-plugin-arrow-methods.js'),
              ],
            },
          },
        },
      ],
    },
    plugins: [
      // the frame, like the renderer, finds the class on window by the component's name
      new webpack.BannerPlugin({
        banner: `window.clComponentClass_${className} = ${BUNDLE_VARIABLE}.default;`,
        footer: true,
        raw: true,
      }),
    ],
  };

  return new Promise((resolve, reject) => {
    webpack(config, (error, stats) => {
      if (error || stats.hasErrors()) {
        reject(error || new Error(stats.toString('errors-only')));
        return;
      }

      resolve({code: fs.readFileSync(path.join(outputDir, `${className}.js`), 'utf8'), outputDir});
    });
  });
}

function assertDataOnly(value, valuePath) {
  if (typeof value === 'function') {
    throw new Error(`${valuePath} is a function: a custom component's manifest holds data only`);
  }

  if (value && typeof value === 'object') {
    Object.entries(value).forEach(([key, item]) => assertDataOnly(item, `${valuePath}.${key}`));
  }
}

function extractManifest(code, className) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {runScripts: 'outside-only'});

  try {
    dom.window.eval(code);

    const manifest = dom.window[`clComponentClass_${className}`]?.define?.manifest;

    if (!manifest || manifest.name !== className) {
      throw new Error(`${className}: the bundle defines no class whose manifest is named ${className}`);
    }

    if (!manifest.componentType) {
      throw new Error(`${className}: the manifest names no componentType`);
    }

    assertDataOnly(manifest, 'manifest');

    return JSON.parse(JSON.stringify(manifest));
  } finally {
    dom.window.close();
  }
}

async function build(componentDirArgument) {
  if (!componentDirArgument) {
    throw new Error('Name the component\'s folder: npm run build:custom -- src/<Name>Component');
  }

  const {className, entry} = findEntry(path.resolve(componentDirArgument));
  const {code, outputDir} = await bundle(entry, className);
  const manifest = extractManifest(code, className);
  const manifestJson = JSON.stringify(manifest, null, 2);
  const bundlePath = path.join(outputDir, `${className}.js`);
  const manifestPath = path.join(outputDir, `${className}.manifest.json`);

  if (Buffer.byteLength(code) > MAX_BUNDLE_BYTES) {
    throw new Error(`${className}: the bundle is larger than ${MAX_BUNDLE_BYTES} bytes`);
  }

  if (Buffer.byteLength(manifestJson) > MAX_MANIFEST_BYTES) {
    throw new Error(`${className}: the manifest is larger than ${MAX_MANIFEST_BYTES} bytes`);
  }

  fs.writeFileSync(manifestPath, manifestJson);

  return {
    className,
    componentType: manifest.componentType,
    bundle: bundlePath,
    bundleBytes: Buffer.byteLength(code),
    manifest: manifestPath,
    manifestBytes: Buffer.byteLength(manifestJson),
  };
}

build(process.argv[2])
  .then(result => console.log(JSON.stringify(result, null, 2)))
  .catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
