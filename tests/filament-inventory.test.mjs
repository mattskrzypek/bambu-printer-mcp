import {trackedMkdtemp} from './support/temp.mjs';
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const serverEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const printerModule = new URL("../dist/printers/bambu.js", import.meta.url).href;

const ONE_TRAY = { connected: true, model: "P2S", status: "IDLE",
  ams: { tray_now: "255", ams: [{ id: "0", tray: [{ id: "0", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "FFFFFFFF", remain: -1 }] }] } };

async function inventoryFixture(t, { binary, profiles, slicerType = "bambustudio", override = false, missing = false, invalidDirectory = false, status = ONE_TRAY, colourCodes, tool = "get_printer_filaments", args = {}, userPresets, model = "p2s", otherInstall = false }) {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "bambu-filament-inventory-"));
  const client = new Client({ name: "filament-inventory-test", version: "1" });
  t.after(async () => {
    await client.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const executable = path.join(root, binary);
  const profilesRoot = path.join(root, profiles);
  const filamentDir = path.join(profilesRoot, "BBL", "filament");
  await fs.mkdir(path.dirname(executable), { recursive: true });
  await fs.writeFile(executable, "fixture executable; must never be launched");
  await fs.mkdir(path.join(profilesRoot, "BBL", "machine"), { recursive: true });
  await fs.mkdir(filamentDir, { recursive: true });
  if (colourCodes) await fs.writeFile(path.join(filamentDir, "filaments_color_codes.json"), JSON.stringify({ data: colourCodes }));
  await fs.writeFile(path.join(filamentDir, "Generic PLA @base.json"), JSON.stringify({ name: "Generic PLA @base", filament_id: "GFL99" }));
  const expectedProfile = path.join(filamentDir, "Generic PLA @BBL P2S.json");
  await fs.writeFile(expectedProfile, JSON.stringify({ name: "Generic PLA @BBL P2S", inherits: "Generic PLA @base" }));
  const userRoot = otherInstall ? path.join(root, ".config/OrcaSlicer/system/BBL") : path.join(root, "user");
  for (const [relative, data] of Object.entries(userPresets ?? {})) {
    await fs.mkdir(path.dirname(path.join(userRoot, relative)), { recursive: true });
    await fs.writeFile(path.join(userRoot, relative), JSON.stringify(data));
  }
  if (invalidDirectory) {
    await fs.rm(filamentDir, { recursive: true });
    await fs.writeFile(filamentDir, "not a profile directory");
  }
  const preload = `
    ${otherInstall ? "delete process.env.BAMBU_SLICER_PROFILE_DIRS;" : ""}
    import { BambuImplementation } from ${JSON.stringify(printerModule)};
    BambuImplementation.prototype.getStatus = async () => (${JSON.stringify(status)});
  `;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`, serverEntry],
    cwd: root,
    env: {
      ...process.env,
      MCP_TRANSPORT: "stdio",
      PRINTER_HOST: "127.0.0.1", BAMBU_PRINTER_HOST: "127.0.0.1",
      BAMBU_SERIAL: "TEST_SERIAL", BAMBU_PRINTER_SERIAL: "TEST_SERIAL",
      BAMBU_TOKEN: "TEST_TOKEN", BAMBU_PRINTER_ACCESS_TOKEN: "TEST_TOKEN",
      BAMBU_MODEL: model, BAMBU_PRINTER_MODEL: model,
      SLICER_TYPE: slicerType, SLICER_PATH: executable, BAMBU_STUDIO_PATH: "",
      BAMBU_PROFILES_ROOT: missing ? path.join(root, "missing-profiles") : override ? profilesRoot : "",
      BAMBU_SLICER_PROFILE_DIRS: userPresets ? userRoot : "",
      ...(otherInstall ? { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root } : {}),
    },
    stderr: "pipe",
  });
  await client.connect(transport);
  const result = await client.callTool({ name: tool, arguments: args });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  return { inventory: JSON.parse(result.content[0].text), expectedProfile };
}

for (const [name, options] of [
  ["Windows installation", { binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles" }],
  ["macOS bundle", { binary: "BambuStudio.app/Contents/MacOS/BambuStudio", profiles: "BambuStudio.app/Contents/Resources/profiles" }],
  ["Linux installation", { binary: "prefix/bin/bambu-studio", profiles: "prefix/share/BambuStudio/profiles" }],
  ["selected Orca installation", { binary: "OrcaSlicer/OrcaSlicer.exe", profiles: "OrcaSlicer/resources/profiles", slicerType: "orcaslicer" }],
  ["explicit profile root", { binary: "selected/bambu-studio.exe", profiles: "custom profiles", override: true }],
]) {
  test(`filament inventory resolves profiles from the ${name}`, async t => {
    const { inventory, expectedProfile } = await inventoryFixture(t, options);
    assert.equal(inventory.summary.loaded_slots, 1);
    assert.equal(inventory.summary.resolved_profile_slots, 1);
    assert.equal(await fs.realpath(inventory.trays[0].resolved_profile_path), await fs.realpath(expectedProfile));
    assert.equal(inventory.trays[0].profile_resolution, "model");
    assert.equal(inventory.trays[0].tray_color, "FFFFFFFF");
    assert.equal(inventory.recommended.load_filaments, inventory.trays[0].resolved_profile_path);
  });
}

const VENDOR_TRAY = { ...ONE_TRAY, ams: { tray_now: "255", ams: [{ id: "0", tray: [{ id: "0", state: 11, tray_info_idx: "VND001", tray_type: "PLA", tray_color: "161616FF", remain: -1 }] }] } };

function vendorPreset(nozzle) {
  // A user filament preset as Bambu Studio saves it: standalone, no "type", one file per nozzle, all sharing the vendor's filament_id.
  return { name: `Vendor PLA @Bambu Lab P2S ${nozzle} nozzle`, from: "User", inherits: "", filament_id: "VND001", filament_type: ["PLA"], compatible_printers: [`Bambu Lab P2S ${nozzle} nozzle`] };
}

test("filament inventory resolves a spool to the user preset made for this printer and nozzle", async t => {
  const userPresets = Object.fromEntries(["0.2", "0.4", "0.6", "0.8"].map(nozzle =>
    [`filament/base/Vendor PLA @Bambu Lab P2S ${nozzle} nozzle.json`, vendorPreset(nozzle)]));
  const { inventory } = await inventoryFixture(t, {
    binary: "prefix/bin/bambu-studio", profiles: "prefix/share/BambuStudio/profiles", status: VENDOR_TRAY, userPresets,
  });
  assert.equal(inventory.summary.resolved_profile_slots, 1);
  assert.equal(path.basename(inventory.trays[0].resolved_profile_path), "Vendor PLA @Bambu Lab P2S 0.4 nozzle.json");
  assert.equal(inventory.trays[0].profile_resolution, "exact-model-nozzle");
  assert.equal(inventory.trays[0].match_confidence, "high");
});

test("filament inventory keeps the bundled profile when a user preset shares its filament_id", async t => {
  const { inventory, expectedProfile } = await inventoryFixture(t, {
    binary: "prefix/bin/bambu-studio", profiles: "prefix/share/BambuStudio/profiles",
    userPresets: { "filament/My PLA.json": { name: "My PLA", from: "User", inherits: "", filament_id: "GFL99", compatible_printers: ["Bambu Lab P2S 0.4 nozzle"] } },
  });
  assert.equal(await fs.realpath(inventory.trays[0].resolved_profile_path), await fs.realpath(expectedProfile));
  assert.equal(inventory.trays[0].profile_resolution, "model");
});

test("filament inventory does not offer a user preset made only for another printer", async t => {
  const { inventory } = await inventoryFixture(t, {
    binary: "prefix/bin/bambu-studio", profiles: "prefix/share/BambuStudio/profiles", status: VENDOR_TRAY,
    userPresets: { "filament/base/Vendor PLA @Bambu Lab X1 Carbon 0.4 nozzle.json": { ...vendorPreset("0.4"), name: "Vendor PLA @Bambu Lab X1 Carbon 0.4 nozzle", compatible_printers: ["Bambu Lab X1 Carbon 0.4 nozzle"] } },
  });
  assert.equal(inventory.summary.resolved_profile_slots, 0);
  assert.equal(inventory.trays[0].resolved_profile_path, null);
  assert.equal(inventory.trays[0].profile_resolution, "unresolved");
});

test("filament inventory does not borrow profiles when its explicit root is missing", async t => {
  const { inventory } = await inventoryFixture(t, {
    binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", missing: true,
  });
  assert.equal(inventory.summary.loaded_slots, 1);
  assert.equal(inventory.summary.resolved_profile_slots, 0);
  assert.equal(inventory.trays[0].resolved_profile_path, null);
  assert.equal(inventory.recommended, null);
});

test("filament inventory remains available when slicer configuration is invalid", async t => {
  const { inventory } = await inventoryFixture(t, {
    binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", slicerType: "invalid-slicer",
  });
  assert.equal(inventory.summary.loaded_slots, 1);
  assert.equal(inventory.summary.resolved_profile_slots, 0);
  assert.equal(inventory.trays[0].resolved_profile_path, null);
});

test("filament inventory remains available when the profile directory cannot be read", async t => {
  const { inventory } = await inventoryFixture(t, {
    binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", invalidDirectory: true,
  });
  assert.equal(inventory.summary.loaded_slots, 1);
  assert.equal(inventory.summary.resolved_profile_slots, 0);
  assert.equal(inventory.trays[0].resolved_profile_path, null);
  assert.equal(inventory.recommended, null);
});

test("counterpart_propose_filaments reads the live AMS once: Studio's colour names, tray labels, and an AMS-HT as print_3mf numbers it", async t => {
  const status = { connected: true, model: "P2S", status: "IDLE", ams: { ams: [
    { id: "0", tray: [{ id: "0", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "000000FF" }, { id: "1", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "FEC600FF" }] },
    { id: "128", tray: [{ id: "0", state: 11, tray_info_idx: "GFL99", tray_type: "PLA", tray_color: "FFFFFFFF" }] }] } };
  const colourCodes = [{ fila_id: "GFL99", fila_color: ["#FEC600FF"], fila_color_name: { en: "Sunflower Yellow" } }, { fila_id: "GFL99", fila_color: ["#FFFFFFFF"], fila_color_name: { en: "Jade White" } },
    { fila_id: "GFA05", fila_color: ["#FFFFFFFF"], fila_color_name: { en: "White" } }];
  const { inventory: proposal } = await inventoryFixture(t, { binary: "Bambu Studio/bambu-studio.exe", profiles: "Bambu Studio/resources/profiles", status, colourCodes,
    tool: "counterpart_propose_filaments", args: { filaments: [{ index: 1, colour: "#000000", material: "PLA" }, { index: 2, colour: "#FFFFFF", material: "PLA" }] } });
  assert.deepEqual(proposal.trays.map(tray => [tray.slot, tray.label, tray.name]),
    [[0, "A1", "PLA"], [1, "A2", "Sunflower Yellow PLA"], [128, "AMS HT A", "Jade White PLA"]], "128, never 512: print_3mf takes the AMS-HT unit id");
  assert.deepEqual(proposal.mapping, [{ index: 1, slot: 0 }, { index: 2, slot: 128 }]);
  assert.ok(proposal.trays.every(tray => tray.profile), "each spool carries the profile slice_stl takes");
});

for (const [model, sibling] of [["a1", "A1 mini"], ["h2d", "H2D Pro"]]) {
  test(`inventory excludes ${sibling} variants for ${model}`, async t => {
    const { inventory } = await inventoryFixture(t, {
      binary: "prefix/bin/bambu-studio", profiles: "prefix/share/BambuStudio/profiles",
      model, status: { ...VENDOR_TRAY, model: model.toUpperCase() },
      userPresets: { "filament/sibling.json": { ...vendorPreset("0.4"), compatible_printers: [`Bambu Lab ${sibling} 0.4 nozzle`] } },
    });
    assert.equal(inventory.trays[0].profile_resolution, "unresolved");
  });
}

for (const [parent, expected] of [["P2S", "exact-model-nozzle"], ["A1", "unresolved"], ["missing", "unresolved"], ["cycle", "unresolved"]]) {
  test(`inventory respects inherited restrictions from ${parent}`, async t => {
    const { inventory } = await inventoryFixture(t, {
      binary: "prefix/bin/bambu-studio", profiles: "prefix/share/BambuStudio/profiles", status: VENDOR_TRAY,
      userPresets: {
        "filament/child.json": { name: "Child", filament_id: "VND001", inherits: "Parent" },
        ...parent === "missing" ? {} : { "filament/parent.json": parent === "cycle"
          ? { name: "Parent", inherits: "Child" }
          : { name: "Parent", compatible_printers: [`Bambu Lab ${parent} 0.4 nozzle`] } },
      },
    });
    assert.equal(inventory.trays[0].profile_resolution, expected);
  });
}

test("inventory ignores other installations when user directories are unset", async t => {
  const { inventory } = await inventoryFixture(t, {
    binary: "prefix/bin/bambu-studio", profiles: "prefix/share/BambuStudio/profiles", status: VENDOR_TRAY,
    otherInstall: true, userPresets: { "filament/unrelated.json": vendorPreset("0.4") },
  });
  assert.equal(inventory.trays[0].profile_resolution, "unresolved");
});

test("inventory honours compatibility supplied by an included filament template", async t => {
  const { inventory } = await inventoryFixture(t, {
    binary: "prefix/bin/bambu-studio", profiles: "prefix/share/BambuStudio/profiles", status: VENDOR_TRAY,
    userPresets: {
      "filament/child.json": { name: "Child", filament_id: "VND001", include: "A1 only" },
      "filament/template.json": { name: "A1 only", compatible_printers: ["Bambu Lab A1 0.4 nozzle"] },
    },
  });
  assert.equal(inventory.trays[0].profile_resolution, "unresolved");
});
