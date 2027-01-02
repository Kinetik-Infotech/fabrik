import { z } from "npm:zod@4.3.6";
import { call, type Tool, tool } from "./tool.ts";

const bookingPages = tool({
  name: "booking_pages",
  description: "List the booking pages, where a visitor to the owner's website books a time that goes straight into a fabrik calendar. Gives each page's slug, title, calendar, " +
    "the calendars it checks, weekly hours, length, gap, notice, days ahead, zone, the mailbox that confirms bookings, the video link, whether it is on, who keeps it, and its address. Administrators only.",
  input: z.object({}),
  run: (ctx) => call(ctx, "fabrik_booking_pages"),
});

const bookingPageSave = tool({
  name: "booking_page_save",
  description: "Make or change a booking page, or turn it on or off. Call with preview true first, show the person what would be saved, and save only once they approve. " +
    "A page that is on lets anyone with its address read its open times and book up to 10 in one go into the calendar, so say so before turning it on. " +
    "Visitors see open times alone, never an event. With confirm_from, the page also emails anyone who books, with no approval for each email: " +
    "the preview says so in emails, so tell the person before they approve. Administrators only.",
  input: z.object({
    page: z.string().min(1).optional().describe("The page to change, by its slug. Leave out to make a new one, which needs slug and title."),
    slug: z.string().max(40).optional().describe("The last part of the page's address, such as intro-call."),
    title: z.string().max(120).optional().describe("What is booked, such as Intro call. It starts each booking's event title."),
    intro: z.string().max(1000).optional().describe("A short text above the times."),
    location: z.string().max(500).optional().describe("Where it happens. Visitors see it."),
    calendar: z.string().min(1).optional().describe("The calendar bookings go into, by name or calendar_id. My calendar when left out of a new page."),
    busy_calendars: z.array(z.string().min(1)).max(20).optional().describe("Other calendars whose events also take a time. The page's own calendar always does."),
    hours: z.array(z.object({
      days: z.array(z.enum(["MO", "TU", "WE", "TH", "FR", "SA", "SU"])).min(1), from: z.string().describe("HH:MM"), to: z.string().describe("HH:MM, or 24:00"),
    })).min(1).max(21).optional().describe("The weekly hours, in the page's zone. Monday to Friday, 09:00 to 17:00, when left out of a new page."),
    minutes: z.number().int().min(10).max(480).optional().describe("How long a booking lasts. 30 when left out of a new page."),
    buffer_minutes: z.number().int().min(0).max(240).optional().describe("The gap kept free before and after every event. 0 when left out of a new page."),
    notice_hours: z.number().int().min(0).max(720).optional().describe("How many hours ahead a visitor must book. 24 when left out of a new page."),
    days_ahead: z.number().int().min(1).max(90).optional().describe("How many days ahead a visitor can book. 28 when left out of a new page."),
    tzid: z.string().max(64).optional().describe("The zone of the hours, such as Europe/London. The calendar's own when left out of a new page."),
    confirm_from: z.string().max(40).optional().describe("The mailbox, by name, that emails each visitor a confirmation with a calendar invitation, and tells its own address of each booking. " +
      "It must have sending set up. Empty to send no email, as a new page does."),
    video_link: z.string().max(2000).optional().describe("The https address of the video call, given to visitors only in the confirmation, so it needs confirm_from. Empty to clear it."),
    on: z.boolean().optional().describe("Whether the page takes bookings. A new page is off."),
    reason: z.string().max(4000).optional().describe("Why it changes, kept with the change."),
    preview: z.boolean().optional().describe("True to see what would be saved. Nothing is saved."),
  }),
  run: (ctx, { preview, ...page }) => call(ctx, "fabrik_booking_page_save", { p_page: Object.fromEntries(Object.entries(page).filter(([, v]) => v !== undefined)), p_preview: preview ?? false }),
});

export const BOOKING_TOOLS: Tool[] = [bookingPages, bookingPageSave];
