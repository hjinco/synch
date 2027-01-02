import { normalizeLocale } from "./i18n";

export type WebErrorLocale = "en" | "ko" | "ja" | "de" | "zh-tw" | "zh-cn" | "uk" | "ru";

export type KnownBackendErrorCode =
  | "sync_paused"
  | "sharing_suspended"
  | "quota_exceeded"
  | "vault_limit_exceeded"
  | "vault_access_denied"
  | "cursor_ahead_of_server";

interface ErrorCatalogEntry {
  codes: Record<KnownBackendErrorCode, string>;
  unknownCode: (code: string) => string;
}

const ERROR_CATALOG: Record<WebErrorLocale, ErrorCatalogEntry> = {
  en: {
    codes: {
      sync_paused:
        "Vault sync is temporarily paused for server repair. Your local edits are preserved. Try again later.",
      sharing_suspended:
        "Shared vault sync is paused until the organization renews Sync Plus.",
      quota_exceeded:
        "Storage quota exceeded. Remove deleted files or upgrade your plan to continue syncing.",
      vault_limit_exceeded:
        "Your current plan has reached its remote vault limit. Delete an unused vault or upgrade your plan to create another.",
      vault_access_denied:
        "Access to this remote vault is no longer available. Check your permissions or contact your organization administrator.",
      cursor_ahead_of_server:
        "Sync was paused because this device's sync history no longer matches the remote vault. Disconnect and reconnect the remote vault in Synch settings.",
    },
    unknownCode: (code) => `Something went wrong. Please try again. (Error code: ${code})`,
  },
  ko: {
    codes: {
      sync_paused:
        "서버 복구를 위해 vault 동기화가 일시 중지되었습니다. 로컬 편집 내용은 보관됩니다. 잠시 후 다시 시도하세요.",
      sharing_suspended:
        "조직에서 Sync Plus 구독을 갱신할 때까지 공유 vault 동기화가 일시 중지됩니다.",
      quota_exceeded:
        "저장 용량 한도를 초과했습니다. 삭제된 파일을 정리하거나 요금제를 업그레이드하세요.",
      vault_limit_exceeded:
        "현재 요금제의 원격 vault 한도에 도달했습니다. 사용하지 않는 vault를 삭제하거나 요금제를 업그레이드하세요.",
      vault_access_denied:
        "이 원격 vault에 더 이상 접근할 수 없습니다. 권한을 확인하거나 조직 관리자에게 문의하세요.",
      cursor_ahead_of_server:
        "이 기기의 동기화 기록이 원격 vault와 일치하지 않아 동기화를 중지했습니다. Synch 설정에서 원격 vault의 연결을 해제한 후 다시 연결하세요.",
    },
    unknownCode: (code) => `문제가 발생했습니다. 다시 시도해 주세요. (오류 코드: ${code})`,
  },
  ja: {
    codes: {
      sync_paused:
        "サーバー修復のため、vault の同期が一時停止されています。ローカルの編集内容は保持されます。しばらくしてから再試行してください。",
      sharing_suspended:
        "組織が Sync Plus を更新するまで、共有 vault の同期は一時停止されます。",
      quota_exceeded:
        "ストレージ容量の上限を超えました。削除済みファイルを整理するか、プランをアップグレードしてください。",
      vault_limit_exceeded:
        "現在のプランのリモート vault 上限に達しました。不要な vault を削除するか、プランをアップグレードしてください。",
      vault_access_denied:
        "このリモート vault へのアクセス権限がありません。権限を確認するか、組織の管理者にお問い合わせください。",
      cursor_ahead_of_server:
        "このデバイスの同期履歴がリモート vault と一致しなくなったため、同期を一時停止しました。Synch 設定でリモート vault の接続を解除して再接続してください。",
    },
    unknownCode: (code) => `エラーが発生しました。もう一度お試しください。（エラーコード: ${code}）`,
  },
  de: {
    codes: {
      sync_paused:
        "Die Vault-Synchronisierung ist vorübergehend für eine Serverreparatur pausiert. Deine lokalen Änderungen bleiben erhalten. Versuche es später erneut.",
      sharing_suspended:
        "Die Synchronisierung geteilter Vaults ist pausiert, bis die Organisation Sync Plus verlängert.",
      quota_exceeded:
        "Speicherlimit überschritten. Entferne gelöschte Dateien oder führe ein Upgrade deines Tarifs durch.",
      vault_limit_exceeded:
        "Dein aktueller Tarif hat das Limit für Remote-Vaults erreicht. Lösche einen nicht genutzten Vault oder führe ein Upgrade durch.",
      vault_access_denied:
        "Der Zugriff auf diesen Remote-Vault ist nicht mehr verfügbar. Prüfe deine Berechtigungen oder kontaktiere deine Organisationsverwaltung.",
      cursor_ahead_of_server:
        "Die Synchronisierung wurde pausiert, da der Synchronisierungsverlauf dieses Geräts nicht mehr mit dem Remote-Vault übereinstimmt. Trenne und verbinde den Remote-Vault in den Synch-Einstellungen erneut.",
    },
    unknownCode: (code) => `Ein Fehler ist aufgetreten. Bitte versuche es erneut. (Fehlercode: ${code})`,
  },
  "zh-tw": {
    codes: {
      sync_paused:
        "因伺服器修復，vault 同步暫時中斷。您的本機編輯內容已保留，請稍後再試。",
      sharing_suspended:
        "在組織續訂 Sync Plus 之前，共享 vault 同步已暫停。",
      quota_exceeded:
        "已超出儲存空間配額。請清理已刪除檔案或升級方案以繼續同步。",
      vault_limit_exceeded:
        "您目前的方案已達到遠端 vault 數量上限。請刪除未使用的 vault 或升級方案。",
      vault_access_denied:
        "無法再存取此遠端 vault。請檢查權限或聯絡組織管理員。",
      cursor_ahead_of_server:
        "此裝置的同步記錄已與遠端 vault 不符，同步已暫停。請在 Synch 設定中中斷並重新連線遠端 vault。",
    },
    unknownCode: (code) => `發生錯誤，請再試一次。（錯誤代碼：${code}）`,
  },
  "zh-cn": {
    codes: {
      sync_paused:
        "因服务器修复，vault 同步暂时暂停。你的本地编辑内容已保留，请稍后重试。",
      sharing_suspended:
        "在组织续订 Sync Plus 之前，共享 vault 同步已暂停。",
      quota_exceeded:
        "已超出存储空间配额。请清理已删除文件或升级方案以继续同步。",
      vault_limit_exceeded:
        "你当前的方案已达到远程 vault 数量上限。请删除未使用的 vault 或升级方案。",
      vault_access_denied:
        "无法再访问此远程 vault。请检查权限或联系组织管理员。",
      cursor_ahead_of_server:
        "此设备的同步记录与远程 vault 不再匹配，同步已暂停。请在 Synch 设置中断开并重新连接远程 vault。",
    },
    unknownCode: (code) => `发生错误，请重试。（错误代码：${code}）`,
  },
  uk: {
    codes: {
      sync_paused:
        "Синхронізацію сховища тимчасово призупинено для технічних робіт на сервері. Ваші локальні зміни збережено. Спробуйте пізніше.",
      sharing_suspended:
        "Синхронізацію спільного сховища призупинено, доки організація не поновить Sync Plus.",
      quota_exceeded:
        "Перевищено квоту сховища. Видаліть видалені файли або оновіть тариф, щоб продовжити синхронізацію.",
      vault_limit_exceeded:
        "Ваш поточний тариф досяг ліміту віддалених сховищ. Видаліть невикористовуване сховище або оновіть тариф, щоб створити нове.",
      vault_access_denied:
        "Доступ до цього віддаленого сховища більше недоступний. Перевірте свої права або зверніться до адміністратора організації.",
      cursor_ahead_of_server:
        "Синхронізацію призупинено, оскільки історія синхронізації цього пристрою більше не збігається з віддаленим сховищем. Відключіть і знову підключіть віддалене сховище в налаштуваннях Synch.",
    },
    unknownCode: (code) => `Щось пішло не так. Спробуйте ще раз. (Код помилки: ${code})`,
  },
  ru: {
    codes: {
      sync_paused:
        "Синхронизация хранилища временно приостановлена для обслуживания сервера. Ваши локальные изменения сохранены. Попробуйте позже.",
      sharing_suspended:
        "Синхронизация общего хранилища приостановлена, пока организация не продлит Sync Plus.",
      quota_exceeded:
        "Превышена квота хранилища. Удалите удалённые файлы или улучшите тариф, чтобы продолжить синхронизацию.",
      vault_limit_exceeded:
        "Ваш текущий тариф достиг лимита удалённых хранилищ. Удалите неиспользуемое хранилище или улучшите тариф, чтобы создать новое.",
      vault_access_denied:
        "Доступ к этому удалённому хранилищу больше недоступен. Проверьте права доступа или обратитесь к администратору организации.",
      cursor_ahead_of_server:
        "Синхронизация приостановлена, так как история синхронизации этого устройства больше не совпадает с удалённым хранилищем. Отключите и снова подключите удалённое хранилище в настройках Synch.",
    },
    unknownCode: (code) => `Что-то пошло не так. Попробуйте ещё раз. (Код ошибки: ${code})`,
  },
};

function resolveLocale(locale?: string): WebErrorLocale {
  const normalized = normalizeLocale(locale);
  if (normalized && Object.hasOwn(ERROR_CATALOG, normalized)) {
    return normalized as WebErrorLocale;
  }
  return "en";
}

export function localizeBackendErrorCode(code: string, locale?: string): string {
  const catalog = ERROR_CATALOG[resolveLocale(locale)];
  const trimmed = code.trim();
  if (Object.hasOwn(catalog.codes, trimmed)) {
    return catalog.codes[trimmed as KnownBackendErrorCode];
  }
  return catalog.unknownCode(trimmed);
}
