/**
 * 全库备份（ZIP：Markdown + 附件 + 目录结构）的桌面适配层（0.4.29）。
 * 数据层（eng-core）：`@/services/backup` 导出 exportVaultZip / restoreVaultZip。
 */
import {
  exportVaultZip,
  restoreVaultZip,
  type ExportVaultResult,
  type RestoreVaultResult,
} from '@/services/backup';

export type VaultExportResult = ExportVaultResult;
export type VaultRestoreResult = RestoreVaultResult;
export type RestoreMode = 'merge' | 'overwrite';

export function hasBackupApi(): boolean {
  return typeof exportVaultZip === 'function' && typeof restoreVaultZip === 'function';
}

export async function exportVaultBackup(): Promise<VaultExportResult> {
  return exportVaultZip();
}

export async function restoreVaultBackup(file: File, mode: RestoreMode): Promise<VaultRestoreResult> {
  return restoreVaultZip(file, { mode });
}
