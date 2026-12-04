import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdtemp, open, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const PACKAGE_NAME = 'com.crunchyroll.crunchyroid';
const APTOIDE_API_BASE_URL = 'https://ws75.aptoide.com/api/7';
const TV_FEATURE = 'android.software.leanback';
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

const isZipFile = async (filepath) => {
  const fileHandle = await open(filepath, 'r');
  try {
    const header = Buffer.alloc(ZIP_SIGNATURE.length);
    const { bytesRead } = await fileHandle.read(header, 0, header.length, 0);
    return bytesRead === header.length && header.equals(ZIP_SIGNATURE);
  } finally {
    await fileHandle.close();
  }
};

const findApkUrl = async (target) => {
  const isTvTarget = target === 'tv';
  const versionsParams = new URLSearchParams({
    package_name: PACKAGE_NAME,
    aab: '1',
    limit: '50',
  });
  const versionsUrl = `${APTOIDE_API_BASE_URL}/listAppVersions?${versionsParams.toString()}`;
  const versionsResponse = await fetch(versionsUrl);
  if (!versionsResponse.ok) {
    throw new Error(`Failed to fetch Aptoide versions (${versionsResponse.status})`);
  }
  const versionsData = await versionsResponse.json();
  const candidates = (versionsData.list ?? [])
    .filter((item) => item.file?.malware?.rank === 'TRUSTED')
    .sort((a, b) => (b.file?.vercode ?? 0) - (a.file?.vercode ?? 0));

  for (const candidate of candidates) {
    const metaParams = new URLSearchParams({ app_id: String(candidate.id) });
    const metaUrl = `${APTOIDE_API_BASE_URL}/app/getMeta?${metaParams.toString()}`;
    const metaResponse = await fetch(metaUrl);
    if (!metaResponse.ok) continue;

    const metaData = await metaResponse.json();
    const file = metaData.data?.file;
    if (!file?.path) continue;

    const features = file.used_features ?? [];
    const isTvApk = features.includes(TV_FEATURE);
    if (isTvApk === isTvTarget) {
      return file.path;
    }
  }

  throw new Error(`Unable to find ${target} APK on Aptoide`);
};

const downloadApk = async (target) => {
  const url = await findApkUrl(target);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download APK (${response.status})`);
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('text/html')) {
    throw new Error(`Unexpected APK content type (${contentType})`);
  }
  if (!response.body) {
    throw new Error('Empty APK response body');
  }

  const filepath = join(process.cwd(), 'crunchyroll.apk');
  await rm(filepath, { force: true });
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(filepath));
    const hasZipSignature = await isZipFile(filepath);
    if (!hasZipSignature) {
      throw new Error('Downloaded file is not a valid APK archive');
    }
  } catch (error) {
    await rm(filepath, { force: true });
    throw error;
  }

  return filepath;
};

const decompileApk = async (apkPath) => {
  const defaultDir = apkPath.replace(/\.(xapk|apk)$/, '');
  const decompiledDir = existsSync(defaultDir) ? await mkdtemp(`${defaultDir}-`) : defaultDir;
  try {
    execFileSync('jadx', ['-d', decompiledDir, apkPath], { stdio: 'inherit' });
  } catch {}
  return decompiledDir;
};

const findConfigurationImpl = async (sourcesDir) => {
  const entries = await readdir(sourcesDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const moduleDir = join(sourcesDir, entry.name);
    const moduleEntries = await readdir(moduleDir, { withFileTypes: true });
    for (const moduleFile of moduleEntries) {
      if (moduleFile.isDirectory()) continue;
      const moduleFilePath = join(moduleDir, moduleFile.name);
      const moduleContents = await readFile(moduleFilePath, 'utf8');
      if (moduleContents.includes(' ConfigurationImpl.kt')) {
        return moduleContents;
      }
    }
  }
};

const parseCredentials = async (decompiledDir) => {
  const sourcesDir = join(decompiledDir, 'sources');
  const configurationImpl = await findConfigurationImpl(sourcesDir);
  if (configurationImpl) {
    const lines = configurationImpl.split('\n');
    const startIndex = lines.findIndex((line) => line.includes('https://sso.crunchyroll.com'));
    const endIndex = lines.findIndex((line) => line.includes('CR-AndroidMobile-SSAI-Prod'));
    const results = lines
      .slice(startIndex, endIndex)
      .map((line) => line.replaceAll(';', ''))
      .map((line) => line.replaceAll('"', ''))
      .map((line) => line.split('= ')[1])
      .map((line) => line.trim());
    const [, , id, secret] = results;
    if (id && secret) return { id, secret };
  }

  const constantsPath = join(
    decompiledDir,
    'sources',
    'com',
    'crunchyroll',
    'api',
    'util',
    'Constants.java',
  );
  const constants = await readFile(constantsPath, 'utf8');
  return {
    id: constants.split(' PROD_CLIENT_ID = "')[1].split('"')[0],
    secret: constants.split(' PROD_CLIENT_SECRET = "')[1].split('"')[0],
  };
};

const parseVersion = async (decompiledDir) => {
  const manifestJsonPath = join(decompiledDir, 'resources', 'manifest.json');
  const manifestXmlPath = join(decompiledDir, 'resources', 'AndroidManifest.xml');
  if (existsSync(manifestJsonPath)) {
    const manifestContent = await readFile(manifestJsonPath, 'utf8');
    const manifest = JSON.parse(manifestContent);
    const version = `${manifest.version_name} (${manifest.version_code})`;
    return version;
  } else if (existsSync(manifestXmlPath)) {
    const manifest = await readFile(manifestXmlPath, 'utf8');
    const version = `${manifest.match(/versionName="([^"]+)"/)[1]} (${manifest.match(/versionCode="([^"]+)"/)[1]})`;
    return version;
  }
};

const extract = async ({ target = 'mobile', output, cleanup = false } = {}) => {
  console.log('Downloading APK...');
  const apkPath = await downloadApk(target);

  console.log('Decompiling APK...');
  const decompiledDir = await decompileApk(apkPath);

  console.log('Parsing version...');
  const version = await parseVersion(decompiledDir);

  console.log('Parsing credentials...');
  const { id, secret } = await parseCredentials(decompiledDir);
  const encoded = Buffer.from(`${id}:${secret}`).toString('base64');
  const authorization = `Basic ${encoded}`;

  console.log(`Cleaning up files...`);
  if (cleanup) await rm(apkPath, { recursive: true, force: true });
  if (cleanup) await rm(decompiledDir, { recursive: true, force: true });

  console.log(`Version: ${version}`);
  console.log(`ID: ${id}`);
  console.log(`Secret: ${secret}`);
  console.log(`Encoded ID with secret: ${encoded}`);
  console.log(`Authorization: ${authorization}`);

  if (output) {
    await writeFile(
      output,
      JSON.stringify({ version, id, secret, encoded, authorization }, null, 2),
    );
  }

  return { version, id, secret, encoded, authorization };
};

const pull = async ({ target = 'mobile' } = {}) => {
  const url = `https://raw.githubusercontent.com/vitalygashkov/crextractor/refs/heads/main/credentials.${target}.json`;
  const credentials = await fetch(url).then((response) => response.json());
  return credentials;
};

export { extract, pull };
