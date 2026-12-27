import { NextRequest, NextResponse } from 'next/server';
import { createRazorpayClient, getRazorpayCredentials } from '@/lib/payments/razorpay-client';
import { handleRazorpayWebhookPost } from '@/lib/payments/razorpay-webhooks';
import { createAdminSupabaseClient } from '@/lib/supabase/server';

export async function POST(request: NextRequest) {
  // Always read the exact raw unparsed request body before signature verification
  const rawBody = await request.text();

  const result = await handleRazorpayWebhookPost(
    {
      rawBody,
      signatureHeader: request.headers.get('x-razorpay-signature'),
      eventIdHeader: request.headers.get('x-razorpay-event-id'),
    },
    {
      getAdminClient: createAdminSupabaseClient,
      getRazorpayClient: () => {
        const creds = getRazorpayCredentials();
        return createRazorpayClient(creds);
      },
    }
  );

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
