// Builds release\Soranix\Soranix.exe: a stand-alone copy of the app with its own name
// and icon, then VMP-signs it with castLabs so Spotify plays in it.
// Run:  node build.js        (needs: npm install, and a castLabs EVS account for signing)
//       --portable: keeps its data in a "data" folder next to it;  --skip-vmp: not signed
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'release', 'Soranix');
const DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');
const APP_FILES = ['main.js', 'preload.js', 'index.html', 'i18n.js', 'app.js', 'ytm.js', 'navidrome.js', 'navidrome-main.js', 'plex.js', 'plex-main.js', 'radio.js', 'radio-main.js', 'pandora.js', 'pandora-main.js', 'cast.js', 'cast-main.js', 'ytm-bridge.js', 'ytm-preload.js', 'eq-frame.js', 'spw-preload.js', 'skin.js', 'versions.js', 'style.css', 'manifest.json', 'downloads.js', 'import-dl.js', 'spf.js', 'local.js', 'local-tags.js', 'chat.js'];
const PORTABLE = process.argv.includes('--portable');    // a copy that keeps its data next to itself
const SKIP_VMP = process.argv.includes('--skip-vmp');    // no castLabs account: Spotify Premium won't play
const pkg = require('./package.json');

const step = s => console.log('\n== ' + s);

step('Copying the app engine');
fs.rmSync(OUT, { recursive: true, force: true });
fs.cpSync(DIST, OUT, { recursive: true });
fs.renameSync(path.join(OUT, 'electron.exe'), path.join(OUT, 'Soranix.exe'));
fs.rmSync(path.join(OUT, 'resources', 'default_app.asar'), { force: true });

step('Adding Soranix');
const appDir = path.join(OUT, 'resources', 'app');
fs.mkdirSync(path.join(appDir, 'icons'), { recursive: true });
for (const f of APP_FILES) fs.copyFileSync(path.join(ROOT, f), path.join(appDir, f));
fs.cpSync(path.join(ROOT, 'locales'), path.join(appDir, 'locales'), { recursive: true });
for (const f of fs.readdirSync(path.join(ROOT, 'icons')).filter(f => /\.(png|ico)$/.test(f)))
  fs.copyFileSync(path.join(ROOT, 'icons', f), path.join(appDir, 'icons', f));
fs.mkdirSync(path.join(appDir, 'helpers'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'helpers', 'balance.exe'), path.join(appDir, 'helpers', 'balance.exe'));
fs.copyFileSync(path.join(ROOT, 'helpers', 'clip.exe'), path.join(appDir, 'helpers', 'clip.exe'));
fs.mkdirSync(path.join(appDir, 'vendor'), { recursive: true });
for (const f of fs.readdirSync(path.join(ROOT, 'vendor')))
  fs.copyFileSync(path.join(ROOT, 'vendor', f), path.join(appDir, 'vendor', f));
// the skins that come with Soranix (skins/CREDITS.txt)
fs.cpSync(path.join(ROOT, 'skins'), path.join(appDir, 'skins'), { recursive: true });
// same "name" as the dev copy, so your login and settings carry over
fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({
  name: 'soranix', productName: 'Soranix', version: pkg.version, main: 'main.js', description: pkg.description,
}, null, 2));

step('Setting the icon and name on Soranix.exe');
// resedit edits the exe's resources in JavaScript (rcedit, the old way, is deprecated).
// It's an ES module, so it's loaded with import(); the rest of the build waits for it.
(async () => {
  const ResEdit = await import('resedit');
  const exePath = path.join(OUT, 'Soranix.exe');
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath));
  const res = ResEdit.NtExecutableResource.from(exe);
  const lang = 1033; // en-US, the language Electron's own icon and strings use
  const icon = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(ROOT, 'icons', 'soranix.ico')));
  const [group] = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, icon.icons.map(i => i.data));
  const [vi] = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  vi.setFileVersion(pkg.version, lang);
  vi.setProductVersion(pkg.version, lang);
  vi.setStringValues({ lang, codepage: 1200 }, {
    ProductName: 'Soranix', FileDescription: 'Soranix', InternalName: 'Soranix',
    OriginalFilename: 'Soranix.exe', CompanyName: 'Soranix', LegalCopyright: '',
    FileVersion: pkg.version, ProductVersion: pkg.version, // "1.0.345", not "1.0.345.0"
  });
  vi.outputToResourceEntries(res.entries);
  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));

  if (PORTABLE) {
    step('Making it portable');
    fs.mkdirSync(path.join(OUT, 'data'), { recursive: true });
    fs.writeFileSync(path.join(OUT, 'portable.txt'), 'Portable mode: Soranix keeps its logins and settings in the "data" folder here.\r\n');
  }

  step('Signing for protected playback (castLabs EVS)');
  // must come last: any change to the exe after this breaks the signature
  // (SORANIX_UNSIGNED=1: set only by build-windows.yml when the EVS secrets are missing)
  if (SKIP_VMP || process.env.SORANIX_UNSIGNED === '1')
    console.warn('::warning::VMP signing SKIPPED (no castLabs EVS account set): Spotify will not play in this Windows build');
  else
    execFileSync('python', ['-m', 'castlabs_evs.vmp', '-n', 'sign-pkg', OUT], { stdio: 'inherit' });

  console.log('\nDone: ' + path.join(OUT, 'Soranix.exe'));
})().catch(e => { console.error(e); process.exit(1); });
