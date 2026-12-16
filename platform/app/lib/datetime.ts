// 时间格式化 helper（客户端用）。
//
// 后端返回的时间是 UTC ISO 串（mysql2 pool 配 timezone:'Z'，把 DB 里的 TIMESTAMP
// 当 UTC 序列化成带 Z 的 ISO），所以这里用 new Date() 解析后按**浏览器所在时区**
// 本地化展示——执行记录 / 通知里的时间因此显示为用户当前机器的本地时间，而非 UTC。
//
// 解析失败（空串 / 非法）时回退原样返回，避免抛错。

/** 把 UTC ISO 时间串格式化为「本地时区」的 YYYY-MM-DD HH:mm:ss。 */
export function fmtLocalTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  );
}
