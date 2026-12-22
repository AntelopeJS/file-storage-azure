import { defineConfig } from "@antelopejs/interface-core/config";

import { DefaultStorage, NamedStorages } from "./environment";

export default defineConfig({
  name: "file-storage-azure-test",
  cacheFolder: ".antelope/cache",
  modules: {
    local: {
      source: {
        type: "local",
        path: ".",
        installCommand: ["pnpm run build"],
      },
      config: { default: DefaultStorage, storages: NamedStorages },
    },
  },
  test: {
    folder: "dist/test",
  },
});
