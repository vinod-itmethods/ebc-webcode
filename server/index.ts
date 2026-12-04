import "dotenv/config";
import express from "express";
import cors from "cors";
import { handleDemo } from "./routes/demo";
import { handleBriefingSubmission } from "./routes/briefing";
import {
  handleSaveProgress,
  handleGetSubmissions,
  handleApproveCustomer,
  handleRejectCustomer,
  handleRemoveCustomer,
  handleGetAllCustomers,
} from "./routes/submissions";
import {
  handleValidateEmail,
  handleRegisterCustomer,
  handleGetPersonalDomains,
  handleGetCustomerProfile,
} from "./routes/customers";
import { rateLimit } from "./lib/rate-limit";
import { verifyCaptcha } from "./lib/captcha";
import { getAuditLogs, logFormSubmission } from "./lib/audit-log";
import { supabase } from "./lib/supabase";
import {
  handlePortalLogin,
  handleAddPortalLogin,
  handleChangePassword,
  handleForgotPassword,
  handleGetResetRequests,
  handleClearResetRequest,
} from "./routes/portal-login";
import {
  handleGetCustomProviders,
  handleAddCustomProvider,
  handleDeleteCustomProvider,
} from "./routes/custom-providers";
import {
  handleGetTimelineEvents,
  handleAddTimelineEvent,
  handleUpdateTimelineEvent,
  handleDeleteTimelineEvent,
} from "./routes/timeline";
import {
  handleSaveProviderProfile,
  handleGetProviderProfile,
} from "./routes/provider-profiles";
import {
  attachSession,
  clearSession,
  getSession,
  requireAdmin,
} from "./lib/session";

export function createServer() {
  const app = express();

  // Security: CORS is restricted to an explicit allow-list configured via
  // CORS_ORIGINS (comma-separated). If unset, only same-origin requests are
  // permitted (no cross-origin access), which also disables the previous
  // fully-open cors() default.
  const corsOrigins = (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin: corsOrigins.length > 0 ? corsOrigins : false,
      credentials: true,
    }),
  );
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Parse and verify the signed session cookie (if any) on every request.
  // This must run after the body parsers (cookie header is available
  // regardless) and before any route handlers that rely on res.locals.session.
  app.use(attachSession);

  // Security: Rate limiting for form submissions (5 per hour per IP)
  const formRateLimit = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: 5, // 5 requests per hour
    message: "Too many briefing submissions. Please try again later.",
  });

  // Security: Rate limiting for login attempts (10 per 15 minutes per IP)
  const loginRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 10, // 10 attempts per 15 minutes
    message: "Too many login attempts. Please try again later.",
  });

  // Example API routes
  app.get("/api/ping", (_req, res) => {
    const ping = process.env.PING_MESSAGE ?? "ping";
    res.json({ message: ping });
  });

  app.get("/api/demo", handleDemo);

  // Session endpoints
  app.post("/api/logout", (req, res) => {
    clearSession(res, req);
    return res.status(200).json({ success: true });
  });

  app.get("/api/session", (req, res) => {
    const session = getSession(req, res);
    if (!session) {
      return res.status(401).json({ authenticated: false });
    }
    return res.status(200).json({
      authenticated: true,
      user: {
        email: session.email,
        role: session.role,
        companyId: session.companyId,
        isAdmin: session.isAdmin,
      },
    });
  });

  // Briefing submission endpoint (with rate limiting)
  app.post("/api/briefing-submission", formRateLimit, handleBriefingSubmission);

  // Form progress tracking endpoints
  app.post("/api/save-progress", handleSaveProgress);
  app.get("/api/submissions", requireAdmin, handleGetSubmissions);

  // Customer registration endpoints
  app.post("/api/validate-email", handleValidateEmail);
  app.post("/api/register-customer", handleRegisterCustomer);
  app.get("/api/personal-domains", handleGetPersonalDomains);
  app.get("/api/customer-profile", handleGetCustomerProfile);

  // Portal login endpoints
  app.post("/api/portal-login", loginRateLimit, handlePortalLogin);
  app.post("/api/portal-login/change-password", handleChangePassword);
  app.post("/api/portal-login/forgot-password", handleForgotPassword);
  app.get(
    "/api/portal-login/reset-requests",
    requireAdmin,
    handleGetResetRequests,
  );
  app.post(
    "/api/portal-login/clear-reset-request",
    requireAdmin,
    handleClearResetRequest,
  );
  app.post("/api/admin/portal-login", requireAdmin, handleAddPortalLogin);

  // Admin customer management endpoints
  app.get("/api/admin/customers", requireAdmin, handleGetAllCustomers);
  app.post(
    "/api/admin/customers/approve",
    requireAdmin,
    handleApproveCustomer,
  );
  app.post("/api/admin/customers/reject", requireAdmin, handleRejectCustomer);
  app.post("/api/admin/customers/remove", requireAdmin, handleRemoveCustomer);

  // Custom providers endpoints
  app.get("/api/custom-providers", handleGetCustomProviders);
  app.post(
    "/api/custom-providers",
    requireAdmin,
    handleAddCustomProvider,
  );
  app.post(
    "/api/custom-providers/delete",
    requireAdmin,
    handleDeleteCustomProvider,
  );

  // Timeline management endpoints
  app.get("/api/timeline-events", handleGetTimelineEvents);
  app.post(
    "/api/admin/timeline-events",
    requireAdmin,
    handleAddTimelineEvent,
  );
  app.post(
    "/api/admin/timeline-events/update",
    requireAdmin,
    handleUpdateTimelineEvent,
  );
  app.post(
    "/api/admin/timeline-events/delete",
    requireAdmin,
    handleDeleteTimelineEvent,
  );

  // Provider profile endpoints
  app.get("/api/provider-profile", handleGetProviderProfile);
  app.post("/api/provider-profile", handleSaveProviderProfile);

  // Audit logs endpoint (admin only)
  app.get("/api/admin/audit-logs", requireAdmin, async (req, res) => {
    try {
      const limit = parseInt((req.query.limit as string) || "100");
      const offset = parseInt((req.query.offset as string) || "0");

      const logs = await getAuditLogs(limit, offset);

      return res.status(200).json({
        success: true,
        logs,
        count: logs.length,
      });
    } catch (error) {
      console.error("Error fetching audit logs:", error);
      return res.status(500).json({
        error: "Failed to fetch audit logs",
      });
    }
  });

  // CAPTCHA verification endpoint
  app.post("/api/verify-captcha", async (req, res) => {
    try {
      const { captchaToken } = req.body;

      if (!captchaToken) {
        return res.status(400).json({
          error: "CAPTCHA token is required",
        });
      }

      const result = await verifyCaptcha(captchaToken);

      return res.status(200).json(result);
    } catch (error) {
      console.error("Error verifying CAPTCHA:", error);
      return res.status(500).json({
        error: "Failed to verify CAPTCHA",
      });
    }
  });

  // Partner access request endpoint
  app.post("/api/partner-access-request", async (req, res) => {
    try {
      const {
        companyName,
        contactName,
        contactEmail,
        contactPhone,
        expertise,
        description,
      } = req.body;

      // Validate required fields
      if (!companyName || !contactName || !contactEmail || !description) {
        return res.status(400).json({
          error: "Missing required fields",
        });
      }

      // Validate email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(contactEmail)) {
        return res.status(400).json({
          error: "Invalid email format",
        });
      }

      // Save to database
      const { error: dbError } = await supabase
        .from("partner_access_requests")
        .insert({
          company_name: companyName,
          contact_name: contactName,
          contact_email: contactEmail,
          contact_phone: contactPhone || null,
          expertise: expertise || [],
          description,
          status: "pending",
        });

      if (dbError) {
        console.error("Error saving partner access request:", dbError);
        return res.status(500).json({
          error: "Failed to process request",
        });
      }

      // Log the partner access request for audit trail
      await logFormSubmission(contactEmail, companyName, req);

      console.log("Partner access request received:", {
        companyName,
        contactName,
        contactEmail,
        contactPhone,
        expertise,
        description,
        timestamp: new Date().toISOString(),
      });

      return res.status(200).json({
        success: true,
        message: "Partner access request submitted successfully",
      });
    } catch (error) {
      console.error("Error processing partner access request:", error);
      return res.status(500).json({
        error: "Failed to process request",
      });
    }
  });

  // Get partner access requests (admin only)
  app.get("/api/admin/partner-requests", requireAdmin, async (req, res) => {
    try {

      const { data, error } = await supabase
        .from("partner_access_requests")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) {
        console.error("Error fetching partner requests:", error);
        return res.status(500).json({ error: "Failed to fetch requests" });
      }

      return res.status(200).json({
        success: true,
        requests: data || [],
      });
    } catch (error) {
      console.error("Error in partner requests endpoint:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Update partner access request status (admin only)
  app.post("/api/admin/partner-requests/update", requireAdmin, async (req, res) => {
    try {
      const { requestId, status, notes } = req.body;
      // Actor identity comes only from the verified session, never from
      // request-supplied headers or body fields.
      const session = getSession(req, res);
      if (!session?.isAdmin) {
        return res.status(403).json({ error: "Admin access required" });
      }
      const adminEmail = session.email;

      if (!requestId || !status) {
        return res.status(400).json({ error: "Missing required fields" });
      }

      const { error: dbError } = await supabase
        .from("partner_access_requests")
        .update({
          status,
          notes: notes || null,
          reviewed_at: new Date().toISOString(),
          reviewed_by: adminEmail,
        })
        .eq("id", requestId);

      if (dbError) {
        console.error("Error updating partner request:", dbError);
        return res.status(500).json({ error: "Failed to update request" });
      }

      return res.status(200).json({
        success: true,
        message: "Request updated successfully",
      });
    } catch (error) {
      console.error("Error in update partner request:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  return app;
}
