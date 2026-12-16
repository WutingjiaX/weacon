type Row = Record<string, unknown>;

/** Claude stores prompts consumed during a running turn as queued attachments. */
export function* claudeHistoryRows(rows: Iterable<Row>): Generator<Row> {
  const seenUsers = new Set<string>();
  for (const original of rows) {
    if (original.isSidechain === true) continue;
    let row = original;
    if (row.type === 'attachment') {
      const attachment = row.attachment as Row | null | undefined;
      if (!attachment || attachment.type !== 'queued_command' || attachment.commandMode !== 'prompt') continue;
      const prompt = attachment.prompt;
      if (typeof prompt !== 'string' && !Array.isArray(prompt)) continue;
      row = {
        ...row,
        type: 'user',
        // The attachment UUID is different from the stdin/replayed user UUID.
        uuid: typeof attachment.source_uuid === 'string' && attachment.source_uuid
          ? attachment.source_uuid : row.uuid,
        message: { role: 'user', content: prompt },
      };
    }
    if (row.type === 'user' && typeof row.uuid === 'string' && row.uuid) {
      if (seenUsers.has(row.uuid)) continue;
      seenUsers.add(row.uuid);
    }
    yield row;
  }
}
