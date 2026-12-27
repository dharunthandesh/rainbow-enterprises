export const VERIFIED_BUSINESS_WHATSAPP_NUMBER = '919176088989';
export const VERIFIED_BUSINESS_PHONE_DISPLAY = '+91 91760 88989';

export interface ContactEnquiryInput {
  name: string;
  email: string;
  subject: string;
  message: string;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeContactEnquiry(input: ContactEnquiryInput): ContactEnquiryInput {
  return {
    name: input.name.trim(),
    email: input.email.trim(),
    subject: input.subject.trim(),
    message: input.message.trim(),
  };
}

export function validateContactEnquiry(
  rawInput: ContactEnquiryInput
): { ok: true; data: ContactEnquiryInput } | { ok: false; error: string } {
  const data = normalizeContactEnquiry(rawInput);
  if (data.name.length < 2) {
    return { ok: false, error: 'Name must be at least 2 characters.' };
  }
  if (!EMAIL_REGEX.test(data.email)) {
    return { ok: false, error: 'Please enter a valid email address.' };
  }
  if (data.subject.length < 4) {
    return { ok: false, error: 'Subject must be at least 4 characters.' };
  }
  if (data.message.length < 10) {
    return { ok: false, error: 'Message must be at least 10 characters.' };
  }
  return { ok: true, data };
}

export function buildContactWhatsAppMessage(rawInput: ContactEnquiryInput): string {
  const data = normalizeContactEnquiry(rawInput);
  return (
    `*New Store Enquiry - Rainbow Enterprises*\n\n` +
    `*Name:* ${data.name}\n` +
    `*Email:* ${data.email}\n` +
    `*Subject:* ${data.subject}\n\n` +
    `*Message:*\n${data.message}`
  );
}

export function buildContactWhatsAppUrl(rawInput: ContactEnquiryInput): string {
  const validation = validateContactEnquiry(rawInput);
  if (!validation.ok) {
    throw new Error(validation.error);
  }
  const message = buildContactWhatsAppMessage(validation.data);
  return `https://wa.me/${VERIFIED_BUSINESS_WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;
}
