'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { 
  Mail, 
  Phone, 
  MapPin, 
  ChevronRight, 
  Clock,
  MessageCircle,
  ExternalLink
} from 'lucide-react';
import {
  buildContactWhatsAppMessage,
  buildContactWhatsAppUrl,
  VERIFIED_BUSINESS_PHONE_DISPLAY,
} from '@/lib/contact/whatsapp';
import { useToast } from '@/hooks/use-toast';
import { Button } from '@/components/ui/button';
import { StoreMap } from '@/components/ui/StoreMap';

const contactSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters'),
  email: z.string().trim().email('Please enter a valid email address'),
  subject: z.string().trim().min(4, 'Subject must be at least 4 characters'),
  message: z.string().trim().min(10, 'Message must be at least 10 characters'),
});

type ContactFormValues = z.infer<typeof contactSchema>;

export default function ContactPage() {
  const { toast } = useToast();
  const [preparedEnquiry, setPreparedEnquiry] = useState<{
    whatsappUrl: string;
    messagePreview: string;
  } | null>(null);

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<ContactFormValues>({
    resolver: zodResolver(contactSchema),
    defaultValues: {
      name: '',
      email: '',
      subject: '',
      message: '',
    },
  });

  const onSubmit = (values: ContactFormValues) => {
    const whatsappUrl = buildContactWhatsAppUrl(values);
    const messagePreview = buildContactWhatsAppMessage(values);
    setPreparedEnquiry({ whatsappUrl, messagePreview });

    if (typeof window !== 'undefined') {
      window.open(whatsappUrl, '_blank', 'noopener,noreferrer');
    }

    toast({
      title: 'Opening WhatsApp Enquiry',
      description: `Your message is pre-filled for ${VERIFIED_BUSINESS_PHONE_DISPLAY}. Tap Send inside WhatsApp to deliver it.`,
    });
  };

  return (
    <div className="space-y-16 pb-20">
      {/* Page Header */}
      <section className="relative py-20 bg-muted/20 border-b border-border overflow-hidden">
        <div className="absolute inset-0 bg-gradient-to-tr from-primary/5 via-background to-secondary/5 z-0" />
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10 text-center space-y-4">
          <h1 className="text-4xl sm:text-5xl font-brand font-black text-[#1e3b26] tracking-tight">
            Contact <span className="font-serif-elegant italic font-normal text-[#b08953] tracking-normal">Us</span>
          </h1>
          <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Link href="/" className="hover:text-primary">Home</Link>
            <ChevronRight className="h-3.5 w-3.5" />
            <span className="font-semibold text-foreground">Contact</span>
          </div>
        </div>
      </section>

      {/* Main Details and Form */}
      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 grid grid-cols-1 lg:grid-cols-12 gap-12 items-start">
        {/* Contact Info Sidebar */}
        <div className="lg:col-span-5 space-y-8">
          <div className="space-y-4">
            <h2 className="text-3xl font-brand font-black text-[#1e3b26] tracking-tight">
              Get In <span className="font-serif-elegant italic font-normal text-[#b08953] tracking-normal">Touch</span>
            </h2>
            <p className="text-muted-foreground text-sm leading-relaxed">
              Have questions about our cold-pressed oil extractions, honey collection, or wholesale requirements? Drop us a message, call, or visit our retail store.
            </p>
          </div>

          <div className="space-y-6">
            <div className="flex gap-4 p-4 border border-border bg-card rounded-2xl shadow-sm">
              <div className="w-12 h-12 bg-primary/10 rounded-xl flex items-center justify-center text-primary flex-shrink-0">
                <Phone className="h-5 w-5" />
              </div>
              <div className="space-y-0.5">
                <h4 className="font-bold text-sm">Call Us</h4>
                <p className="text-sm text-muted-foreground">+91 91760 88989</p>
                <p className="text-xs text-muted-foreground mt-0.5">Mon - Sat: 9:00 AM - 7:00 PM</p>
              </div>
            </div>

            <div className="flex gap-4 p-4 border border-border bg-card rounded-2xl shadow-sm">
              <div className="w-12 h-12 bg-primary/10 rounded-xl flex items-center justify-center text-primary flex-shrink-0">
                <Mail className="h-5 w-5" />
              </div>
              <div className="space-y-0.5">
                <h4 className="font-bold text-sm">Email Support</h4>
                <p className="text-sm text-muted-foreground">raiinbow27@gmail.com</p>
                <p className="text-xs text-muted-foreground mt-0.5">We reply in 24 business hours.</p>
              </div>
            </div>

            <div className="flex gap-4 p-4 border border-border bg-card rounded-2xl shadow-sm">
              <div className="w-12 h-12 bg-primary/10 rounded-xl flex items-center justify-center text-primary flex-shrink-0">
                <MapPin className="h-5 w-5" />
              </div>
              <div className="space-y-0.5">
                <h4 className="font-bold text-sm">Main Office & Store</h4>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  No:1, Vandikaran St, opp. Srinivasa Theatre,<br />
                  Panneerselvam Nagar, West Mambalam,<br />
                  Chennai, Tamil Nadu 600033
                </p>
                <a
                  href="https://maps.app.goo.gl/1U8Heb6paBpXJhgt6"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs font-semibold text-primary hover:underline mt-1 inline-block"
                >
                  View on Google Maps →
                </a>
              </div>
            </div>

            <div className="flex gap-4 p-4 border border-border bg-card rounded-2xl shadow-sm">
              <div className="w-12 h-12 bg-primary/10 rounded-xl flex items-center justify-center text-primary flex-shrink-0">
                <Clock className="h-5 w-5" />
              </div>
              <div className="space-y-0.5">
                <h4 className="font-bold text-sm">Store Hours</h4>
                <p className="text-sm text-muted-foreground">Everyday: 9:00 AM - 9:00 PM</p>
              </div>
            </div>
          </div>
        </div>

        {/* Contact Form */}
        <div className="lg:col-span-7 bg-card border border-border rounded-3xl p-6 sm:p-8 shadow-md">
          {preparedEnquiry ? (
            <div className="space-y-5 py-4">
              <div className="space-y-2">
                <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-500/10 text-emerald-700 text-xs font-bold border border-emerald-500/20">
                  <MessageCircle className="h-4 w-4" />
                  WhatsApp Enquiry Prepared
                </div>
                <h3 className="text-xl font-bold text-[#1e3b26]">
                  Complete Your Message on WhatsApp
                </h3>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  We have prepared your enquiry for WhatsApp ({VERIFIED_BUSINESS_PHONE_DISPLAY}). Your message is only sent once you press <strong>Send</strong> inside WhatsApp. If the WhatsApp tab was blocked, use the button below.
                </p>
              </div>

              <div className="bg-muted/40 border border-border rounded-2xl p-4 text-xs font-mono text-foreground whitespace-pre-line leading-relaxed">
                {preparedEnquiry.messagePreview}
              </div>

              <div className="flex flex-col sm:flex-row gap-3">
                <a
                  href={preparedEnquiry.whatsappUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-2 bg-[#25D366] hover:bg-[#20ba59] text-white font-semibold px-6 py-3.5 rounded-xl text-sm shadow-sm transition-colors"
                >
                  <MessageCircle className="h-4 w-4" />
                  Open WhatsApp ({VERIFIED_BUSINESS_PHONE_DISPLAY})
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setPreparedEnquiry(null)}
                  className="px-6 py-3.5 rounded-xl text-sm font-semibold"
                >
                  Edit Enquiry
                </Button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="contact-name" className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Your Name
                  </label>
                  <input
                    id="contact-name"
                    {...register('name')}
                    type="text"
                    aria-invalid={Boolean(errors.name)}
                    aria-describedby={errors.name ? 'contact-name-error' : undefined}
                    placeholder="John Doe"
                    className="w-full px-4 py-3 bg-muted/40 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                  />
                  {errors.name && (
                    <p id="contact-name-error" role="alert" className="text-xs text-destructive">
                      {errors.name.message}
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="contact-email" className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Email Address
                  </label>
                  <input
                    id="contact-email"
                    {...register('email')}
                    type="email"
                    aria-invalid={Boolean(errors.email)}
                    aria-describedby={errors.email ? 'contact-email-error' : undefined}
                    placeholder="john@example.com"
                    className="w-full px-4 py-3 bg-muted/40 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                  />
                  {errors.email && (
                    <p id="contact-email-error" role="alert" className="text-xs text-destructive">
                      {errors.email.message}
                    </p>
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="contact-subject" className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  Subject
                </label>
                <input
                  id="contact-subject"
                  {...register('subject')}
                  type="text"
                  aria-invalid={Boolean(errors.subject)}
                  aria-describedby={errors.subject ? 'contact-subject-error' : undefined}
                  placeholder="Product Inquiry, Wholesale, Partnership"
                  className="w-full px-4 py-3 bg-muted/40 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                />
                {errors.subject && (
                  <p id="contact-subject-error" role="alert" className="text-xs text-destructive">
                    {errors.subject.message}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="contact-message" className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  Message
                </label>
                <textarea
                  id="contact-message"
                  {...register('message')}
                  rows={5}
                  aria-invalid={Boolean(errors.message)}
                  aria-describedby={errors.message ? 'contact-message-error' : undefined}
                  placeholder="Describe your query in detail..."
                  className="w-full px-4 py-3 bg-muted/40 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                />
                {errors.message && (
                  <p id="contact-message-error" role="alert" className="text-xs text-destructive">
                    {errors.message.message}
                  </p>
                )}
              </div>

              <p className="text-xs text-muted-foreground">
                Submitting opens WhatsApp ({VERIFIED_BUSINESS_PHONE_DISPLAY}) with your formatted enquiry so you can review and send it directly.
              </p>

              <Button
                type="submit"
                className="w-full bg-primary hover:bg-primary/95 text-primary-foreground font-semibold py-6 rounded-xl flex items-center justify-center gap-2 shadow-md shadow-primary/25 cursor-pointer"
              >
                <MessageCircle className="h-4.5 w-4.5" />
                Continue to WhatsApp Enquiry
              </Button>
            </form>
          )}
        </div>
      </section>

      {/* Map Section */}
      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-6">
        <h3 className="font-brand font-black text-2xl text-[#1e3b26] text-center lg:text-left">
          Find Us on <span className="font-serif-elegant italic font-normal text-[#b08953] tracking-normal">Google Maps</span>
        </h3>
        <StoreMap height={450} showInfoBar />
      </section>
    </div>
  );
}
