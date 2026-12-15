import React from 'react'
import sdk from 'momai:sdk'
import { resolveLocale, translate } from '../i18n'

interface ErrorBoundaryState {
  hasError: boolean
  errorMessage: string
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { hasError: false, errorMessage: '' }
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error instanceof Error ? error.message : String(error || '')
    }
  }

  componentDidCatch(error: unknown) {
    try {
      sdk.log?.('error', 'MomAI Docs UI error', error)
    } catch {
      // ignore logging failures
    }
  }

  private reset = () => {
    this.setState({ hasError: false, errorMessage: '' })
  }

  render() {
    if (!this.state.hasError) return this.props.children
    const t = (text: string, vars?: Record<string, string | number>) =>
      translate(resolveLocale(sdk.i18n?.getLocale?.()), text, vars)
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center p-6">
        <div role="alert" className="max-w-md w-full rounded-2xl bg-card border border-border p-6 text-center space-y-3 shadow-glass-md">
          <h2 className="text-sm font-semibold text-text">{t('Algo deu errado ao exibir esta tela.')}</h2>
          {this.state.errorMessage && (
            <p className="text-xs text-text-muted break-words">{this.state.errorMessage}</p>
          )}
          <button
            type="button"
            onClick={this.reset}
            className="h-9 px-4 rounded-xl bg-accent text-bg text-xs font-semibold hover:opacity-90"
          >
            {t('Tentar novamente')}
          </button>
        </div>
      </div>
    )
  }
}
