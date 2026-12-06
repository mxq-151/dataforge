import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const explicitHome = process.env.DATAFORGE_TEST_HOME?.trim()
const home = explicitHome || fs.mkdtempSync(path.join(os.tmpdir(), "dataforge-home-"))
process.env.DATAFORGE_HOME = home
process.env.DATAFORGE_API_HOST = "http://localhost:8082"
