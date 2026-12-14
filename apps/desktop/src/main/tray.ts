/**
 * 系统托盘：Windows 任务栏右下角的「隐藏图标区」、macOS 菜单栏。
 *
 * 这里只负责「把图标放上去 + 把点击转成回调」，具体菜单项由 main 组装，
 * 免得托盘模块反过来依赖窗口/设置，两个方向都能被单测或手动替换。
 */

import { Menu, Tray, nativeImage, type MenuItemConstructorOptions } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";

export interface TrayOptions {
  /** 图标目录：开发态是 build/，打包态是 resources/icons/。 */
  iconDir: string;
  tooltip: string;
  /** 每次右键都重新取一遍，菜单里的「显示/隐藏桌宠」才能跟着状态变。 */
  menu: () => MenuItemConstructorOptions[];
  /** 左键点击（Windows 习惯：打开面板）。 */
  onActivate: () => void;
}

const isMac = process.platform === "darwin";

export class AppTray {
  private tray: Tray | undefined;

  constructor(private readonly opts: TrayOptions) {}

  get exists(): boolean {
    return this.tray !== undefined;
  }

  /** 幂等：已经创建就直接返回成功。 */
  create(): boolean {
    if (this.tray) return true;

    const file = isMac ? "trayTemplate.png" : "tray.png";
    const iconPath = path.join(this.opts.iconDir, file);
    if (!existsSync(iconPath)) {
      console.warn(`[tray] 图标缺失，跳过托盘：${iconPath}`);
      return false;
    }
    let image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) {
      console.warn(`[tray] 图标读取失败，跳过托盘：${iconPath}`);
      return false;
    }

    if (isMac) {
      // 模板图：系统会按菜单栏明暗自动反色；@2x 一起挂上，Retina 才不糊。
      const retina = path.join(this.opts.iconDir, "trayTemplate@2x.png");
      if (existsSync(retina)) {
        const image2 = nativeImage.createFromPath(retina);
        if (!image2.isEmpty()) {
          image.addRepresentation({ scaleFactor: 2, buffer: image2.toPNG() });
        }
      }
      image.setTemplateImage(true);
    }

    this.tray = new Tray(image);
    this.tray.setToolTip(this.opts.tooltip);
    this.tray.setContextMenu(Menu.buildFromTemplate(this.opts.menu()));
    this.tray.on("click", () => this.opts.onActivate());
    console.log(`[tray] 已创建（${process.platform}，${path.basename(iconPath)}）`);
    return true;
  }

  /** 状态变了（比如桌宠被隐藏）就重建菜单。 */
  refreshMenu(): void {
    if (!this.tray) return;
    this.tray.setContextMenu(Menu.buildFromTemplate(this.opts.menu()));
  }

  destroy(): void {
    if (!this.tray) return;
    this.tray.destroy();
    this.tray = undefined;
  }
}
