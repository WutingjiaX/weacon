export function auditMigrationSql(sql) {
  const risks = [];
  const statements = sql.split(';').map((value) => value.trim()).filter(Boolean);
  for (const statement of statements) {
    const summary = statement.replace(/\s+/g, ' ').slice(0, 180);
    if (/\b(?:DROP|RENAME|MODIFY|CHANGE)\b/i.test(statement)) {
      risks.push({ code: 'destructive-ddl', statement: summary });
    }
    if (/\bALTER\s+TABLE\b[\s\S]*\bADD\s+(?:UNIQUE|CONSTRAINT|FOREIGN\s+KEY|PRIMARY\s+KEY)\b/i.test(statement)) {
      risks.push({ code: 'write-semantics-constraint', statement: summary });
    }
    if (/\bADD\s+COLUMN\s+[^,;]+\bNOT\s+NULL\b(?![^,;]*\bDEFAULT\b)/i.test(statement)) {
      risks.push({ code: 'not-null-without-default', statement: summary });
    }
    if (/^(?:--[^\n]*\n\s*)*(?:UPDATE|DELETE|INSERT|REPLACE)\b/i.test(statement)) {
      risks.push({ code: 'data-mutation', statement: summary });
    }
  }
  return risks;
}
