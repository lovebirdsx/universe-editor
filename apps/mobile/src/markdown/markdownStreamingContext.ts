import { createContext, useContext } from 'react'

export const MarkdownStreamingContext = createContext(false)

export function useMarkdownStreaming(): boolean {
  return useContext(MarkdownStreamingContext)
}
