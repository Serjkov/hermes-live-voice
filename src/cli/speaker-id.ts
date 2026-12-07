import { resolve } from "node:path";
import { editProfile, importCatalog, listProfiles } from "../adapters/outbound/speaker-id/profiles.js";
import { SpeakerSettings } from "../speaker-config.js";

export const SPEAKER_HELP = `hermes-live speaker-id list
hermes-live speaker-id import <profiles.json>
hermes-live speaker-id rename <speaker-id> <display-name>
hermes-live speaker-id remove <speaker-id>

Local operator commands. Set SPEAKER_ID_PROFILES for a custom catalog.
Import adds or replaces entries by ID. Restart the gateway to apply changes.`;

export async function runSpeakerCommand(args: string[]): Promise<void> {
  if (!args.length || (args.length === 1 && ["help", "-h", "--help"].includes(args[0]!))) {
    console.log(SPEAKER_HELP);
    return;
  }
  const path = SpeakerSettings.shape.SPEAKER_ID_PROFILES.parse(process.env.SPEAKER_ID_PROFILES);
  if (args.length === 1 && args[0] === "list") {
    console.log(JSON.stringify(await listProfiles(path), null, 2));
  } else if (args.length === 2 && args[0] === "import") {
    console.log(`Imported ${await importCatalog(path, resolve(args[1]!))} speaker profiles.`);
  } else if (args.length === 3 && args[0] === "rename") {
    await editProfile(path, args[1]!, args[2]);
  } else if (args.length === 2 && args[0] === "remove") {
    await editProfile(path, args[1]!);
  } else {
    throw new Error(SPEAKER_HELP);
  }
}
