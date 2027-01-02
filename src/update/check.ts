import { saveLatestVersion } from "./notify";

// Started by notifyCliUpdate. There is nobody to tell when npm does not answer;
// the next check is a day later.
saveLatestVersion().catch(() => undefined);
