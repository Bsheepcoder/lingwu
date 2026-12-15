/**
 * 旧产品名（Lingwu / Homeport）的 userData 迁移。
 *
 * `productName` 改过两次：`Homeport` → `Lingwu`（0.1.2）→ `Lumi`（0.4.x 之后）。
 * Electron 的 `userData` 目录随应用名变化，不做迁移，旧用户的设置与角色就会
 * "凭空消失"。这里做一次性、只读源目录的复制迁移：
 *  - 只搬用户看得见的数据（设置、角色、性格档案、模型配置）；
 *  - **不搬凭据**：safeStorage 的密钥条目可能随应用名变化，复制过去也解不开，
 *    与其留下一个"损坏的凭据文件"，不如让用户重填（现有 UI 已有该入口）；
 *  - 从不删除、不改写旧目录，用户回退旧版本仍然可用；
 *  - 幂等：目标文件已存在就跳过，成功/失败都写标记，失败的下次启动重试。
 *
 * 这个模块不 import electron，目录由调用方传入，因此可以用临时目录直接单测。
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

/**
 * 直接前身在前：
 *  - `@desktop-pet/desktop`：开发态 / 旧安装包实际使用的目录（Electron 的 app name 是包名）；
 *  - `Lingwu`：0.1.2 起的 productName；
 *  - `Homeport`：更早的 productName。
 * 取第一个存在的目录，避免把更早删除的角色从旧目录里"复活"。
 */
export const LEGACY_PRODUCT_NAMES = ["@desktop-pet/desktop", "Lingwu", "Homeport"] as const;

export const MIGRATION_MARKER = ".lumi-user-data-migration.json";

/** 这些文件直接复制；凭据文件（model-credential.bin、GitHub 令牌）刻意不在列表里。 */
const COPY_FILES = ["settings.json", "character-profiles.json", "model-config.json"] as const;

/** 整个目录复制。角色包都是普通文件，fflate 解出来的条目不会带符号链接。 */
const COPY_DIRS = ["characters"] as const;

export interface UserDataMigrationOptions {
  /** Electron `app.getPath("appData")`，即各产品目录的父目录。 */
  appDataDir: string;
  /** Electron `app.getPath("userData")`，当前产品的数据目录。 */
  currentDir: string;
  /** 当前产品名，用来判断是否真的改过名。 */
  currentName: string;
  /** 旧产品名，按"直接前身在前"排序；默认 `Lingwu` → `Homeport`。 */
  legacyNames?: readonly string[];
}

export interface UserDataMigrationIssue {
  entry: string;
  message: string;
}

export interface UserDataMigrationResult {
  status: "skipped-same-name" | "skipped-no-legacy" | "skipped-current" | "migrated" | "partial";
  copied: string[];
  errors: UserDataMigrationIssue[];
  markerPath: string;
}

interface Marker {
  version: 1;
  complete: boolean;
  at: string;
  from: string;
  to: string;
  copied: string[];
  errors: UserDataMigrationIssue[];
}

export function migrateLegacyUserData(options: UserDataMigrationOptions): UserDataMigrationResult {
  const markerPath = path.join(options.currentDir, MIGRATION_MARKER);
  const skipped = (
    status: UserDataMigrationResult["status"],
    copied: string[] = [],
    errors: UserDataMigrationIssue[] = [],
  ): UserDataMigrationResult => ({ status, copied, errors, markerPath });

  const candidates = (options.legacyNames ?? LEGACY_PRODUCT_NAMES).filter(
    (name) => name !== options.currentName,
  );
  if (candidates.length === 0) return skipped("skipped-same-name");

  const sourceName = candidates.find((name) => existsSync(path.join(options.appDataDir, name)));
  if (!sourceName) return skipped("skipped-no-legacy");
  const legacyDir = path.join(options.appDataDir, sourceName);

  const marker = readMarker(markerPath);
  if (marker?.complete) return skipped("skipped-current");

  // 没有标记但当前目录已经有数据：说明用户已经在新版本里配置过（或手动搬过），
  // 再做一次自动复制只会覆盖/混淆，写个标记收工。
  if (!marker && hasCurrentData(options.currentDir)) {
    writeMarker(markerPath, {
      version: 1,
      complete: true,
      at: new Date().toISOString(),
      from: legacyDir,
      to: options.currentDir,
      copied: [],
      errors: [],
    });
    return skipped("skipped-current");
  }

  const copied: string[] = [];
  const errors: UserDataMigrationIssue[] = [];

  try {
    mkdirSync(options.currentDir, { recursive: true });
  } catch (error) {
    errors.push({ entry: ".", message: message(error) });
  }

  if (errors.length === 0) {
    for (const entry of COPY_FILES) {
      const source = path.join(legacyDir, entry);
      const target = path.join(options.currentDir, entry);
      if (!existsSync(source) || existsSync(target)) continue;
      try {
        cpSync(source, target, { errorOnExist: false, force: false });
        copied.push(entry);
      } catch (error) {
        errors.push({ entry, message: message(error) });
      }
    }

    for (const entry of COPY_DIRS) {
      const source = path.join(legacyDir, entry);
      const target = path.join(options.currentDir, entry);
      if (!existsSync(source) || existsSync(target)) continue;
      try {
        cpSync(source, target, { recursive: true, errorOnExist: false, force: false });
        copied.push(entry);
      } catch (error) {
        errors.push({ entry, message: message(error) });
      }
    }
  }

  const result = errors.length === 0 ? "migrated" : "partial";
  writeMarker(markerPath, {
    version: 1,
    complete: errors.length === 0,
    at: new Date().toISOString(),
    from: legacyDir,
    to: options.currentDir,
    copied,
    errors,
  });
  return skipped(result, copied, errors);
}

function readMarker(file: string): Marker | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Marker>;
    if (raw && raw.version === 1 && typeof raw.complete === "boolean") {
      return {
        version: 1,
        complete: raw.complete,
        at: String(raw.at ?? ""),
        from: String(raw.from ?? ""),
        to: String(raw.to ?? ""),
        copied: Array.isArray(raw.copied) ? raw.copied.map(String) : [],
        errors: Array.isArray(raw.errors)
          ? raw.errors.map((item) => ({
              entry: String((item as UserDataMigrationIssue)?.entry ?? ""),
              message: String((item as UserDataMigrationIssue)?.message ?? ""),
            }))
          : [],
      };
    }
  } catch {
    /* 标记损坏就当没迁移过，下面会按实际文件继续 */
  }
  return undefined;
}

function writeMarker(file: string, marker: Marker): void {
  try {
    writeFileSync(file, `${JSON.stringify(marker, null, 2)}\n`, "utf8");
  } catch {
    /* 标记写不了不该阻断迁移；最坏情况是下次启动再检查一遍文件是否存在 */
  }
}

function hasCurrentData(dir: string): boolean {
  if (!existsSync(dir)) return false;
  for (const entry of COPY_FILES) {
    if (existsSync(path.join(dir, entry))) return true;
  }
  for (const entry of COPY_DIRS) {
    try {
      if (statSync(path.join(dir, entry)).isDirectory() && readdirSync(path.join(dir, entry)).length > 0) {
        return true;
      }
    } catch {
      /* 目录不存在或读不了，继续看下一项 */
    }
  }
  return false;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
