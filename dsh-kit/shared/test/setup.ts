import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const home = fs.mkdtempSync(path.join(os.tmpdir(), "dataforge-home-"))
process.env.DATAFORGE_HOME = home
process.env.DATAFORGE_API_HOST = "http://localhost:8082"
