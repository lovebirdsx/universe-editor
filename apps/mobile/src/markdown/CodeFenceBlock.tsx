export function CodeFenceBlock({ code, lang }: { readonly code: string; readonly lang: string }) {
  return (
    <div className="md-code-block">
      {lang !== '' && <div className="md-code-block__lang">{lang}</div>}
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
    </div>
  )
}
