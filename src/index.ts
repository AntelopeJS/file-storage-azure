import { ImplementInterface } from "@antelopejs/interface-core";

import { closeStorages, type Config, openStorages } from "./storages";

export type { Config, StorageConfig } from "./storages";

export async function construct(config: Config): Promise<void> {
  await openStorages(config);
  const [fileStorageInterface, fileStorageImplementation] = await Promise.all([
    import("@antelopejs/interface-file-storage"),
    import("./implementations/file-storage"),
  ]);
  void ImplementInterface(fileStorageInterface, fileStorageImplementation);
}

export function start(): void {}

export function stop(): void {}

export function destroy(): void {
  closeStorages();
}
