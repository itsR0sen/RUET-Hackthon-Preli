/**
 * Night Watch HTTP Server Entrypoint.
 */

import "dotenv/config";
import { createApp } from "./app.js";

const PORT = Number(process.env.PORT || 8000);
const { app } = createApp();

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[night-watch] listening on http://0.0.0.0:${PORT}`);
});
