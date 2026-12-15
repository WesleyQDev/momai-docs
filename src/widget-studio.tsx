import React, { useEffect, useState } from 'react'
import sdk from 'momai:sdk'
import { useDocsI18n } from './ui/i18n'
import { unwrapApiResponse } from './ui/shared/api-response'

export default function DocsStudioWidget() {
  const { t } = useDocsI18n()
  const [projects, setProjects] = useState<any[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')

  useEffect(() => {
    let cancelled = false
    void sdk.api
      .get('/extensions/momai-docs/projects')
      .then((res: any) => {
        if (cancelled) return
        const parsed = unwrapApiResponse(res)
        if (parsed.ok && Array.isArray(parsed.data?.projects)) {
          setProjects(parsed.data.projects.slice(0, 3))
          setStatus('ready')
        } else {
          setStatus('error')
        }
      })
      .catch(() => {
        if (!cancelled) setStatus('error')
      })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="h-full w-full p-3.5 flex flex-col justify-between bg-card text-text rounded-xl border border-border">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold tracking-tight text-text">MomAI Docs</span>
        <span className="px-2 py-0.5 rounded-full bg-input border border-border text-[10px] font-medium text-accent tabular-nums">
          {t('{count} projetos', { count: projects.length })}
        </span>
      </div>
      <div className="space-y-1.5 my-1" role={status === 'error' ? 'alert' : undefined}>
        {status === 'loading' ? (
          <div className="text-[11px] text-text-muted">{t('Carregando projeto...')}</div>
        ) : status === 'error' ? (
          <div className="text-[11px] text-error">{t('Falha ao carregar projetos.')}</div>
        ) : projects.length === 0 ? (
          <div className="text-[11px] text-text-muted">{t('Nenhum projeto recente')}</div>
        ) : (
          projects.map((p) => (
            <div key={p.id} className="flex items-center gap-2 text-[11px] text-text-muted truncate">
              <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" />
              <span className="truncate">{p.name}</span>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
