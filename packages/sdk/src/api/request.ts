import {
  MaritacaError,
  MaritacaAPIError,
  MaritacaNetworkError,
} from '../errors.js'

/**
 * Chamada JSON autenticada à API do Maritaca, com os erros do SDK.
 */
export async function apiRequest<T>(
  baseUrl: string,
  apiKey: string,
  path: string,
  init: RequestInit,
  fallbackMessage: string,
): Promise<T> {
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...init.headers,
      },
    })

    if (!response.ok) {
      const errorData = (await response.json().catch(() => ({}))) as Record<string, any>
      throw new MaritacaAPIError(errorData.message || fallbackMessage, response.status, errorData)
    }

    return (await response.json()) as T
  } catch (error: any) {
    if (error instanceof MaritacaAPIError) {
      throw error
    }
    if (error instanceof TypeError && error.message.includes('fetch')) {
      throw new MaritacaNetworkError('Network error: Failed to connect to Maritaca API', error)
    }
    throw new MaritacaError(error.message || 'Unknown error occurred', 'UNKNOWN_ERROR')
  }
}
