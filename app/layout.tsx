import type { Metadata } from 'next'
import { Geist, Geist_Mono } from 'next/font/google'
import { Toaster } from '@/components/ui/sonner'
import './globals.css'

const geistSans = Geist({
  variable: '--font-geist-sans',
  subsets: ['latin'],
})

const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
})

export const metadata: Metadata = {
  title: 'Mission Control',
  description: 'Portfolio operating system for an AI-native holding company',
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased dark`}>
      <body className="min-h-full flex flex-col bg-background text-foreground">
        {process.env.MC_SANDBOX === '1' && (
          <div role="status" className="pointer-events-none fixed inset-x-0 bottom-0 z-[100] bg-amber-400 py-1 text-center text-xs font-bold tracking-widest text-black">
            SANDBOX: this PC only, not live Mission Control
          </div>
        )}
        {children}
        <Toaster position="bottom-right" richColors />
      </body>
    </html>
  )
}
