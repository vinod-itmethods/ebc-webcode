import { useState, useEffect } from "react";
import { useNavigate, Link } from "react-router-dom";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { Button } from "@/components/ui/button";
import { AlertCircle, Home, Eye, EyeOff } from "lucide-react";

function sanitizeEmail(value: string): string {
  return value.replace(/[^a-zA-Z0-9._%+\-@]/g, "");
}

export default function AdminLogin() {
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // If already authenticated per the server session, redirect to submissions page
  useEffect(() => {
    let cancelled = false;

    const checkSession = async () => {
      try {
        const response = await fetch("/api/session", {
          credentials: "same-origin",
        });

        if (cancelled) return;

        if (response.ok) {
          const data = await response.json();
          if (data?.user?.isAdmin) {
            localStorage.setItem(
              "adminEmail",
              sanitizeEmail(data.user.email || ""),
            );
            navigate("/admin/submissions", { replace: true });
            return;
          }
        }

        // Not an authenticated admin session; clear any stale local state
        localStorage.removeItem("adminEmail");
      } catch (err) {
        console.error("Session check failed:", err);
        localStorage.removeItem("adminEmail");
      }
    };

    checkSession().catch((err) => {
      console.error("Session check failed:", err);
    });

    return () => {
      cancelled = true;
    };
  }, [navigate]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    // Validate email is @itmethods.com
    if (!email.endsWith("@itmethods.com")) {
      setError(
        "Only @itmethods.com email addresses can access the admin portal",
      );
      setLoading(false);
      return;
    }

    try {
      const response = await fetch("/api/portal-login", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email: email.toLowerCase(),
          password,
        }),
      });

      if (response.ok) {
        const data = await response.json();

        if (data?.user?.isAdmin === true) {
          localStorage.setItem(
            "adminEmail",
            sanitizeEmail(data.user.email || email),
          );
          navigate("/admin/submissions");
        } else {
          // Authenticated, but not an admin account; terminate the session
          try {
            await fetch("/api/logout", {
              method: "POST",
              credentials: "same-origin",
            });
          } catch (logoutErr) {
            console.error("Logout after non-admin login failed:", logoutErr);
          }
          setError(
            "Only @itmethods.com administrator accounts can access the admin portal",
          );
          setPassword("");
          setLoading(false);
        }
      } else {
        let message = "Invalid email or password";
        try {
          const errorData = await response.json();
          if (errorData?.error) {
            message = errorData.error;
          }
        } catch {
          // ignore JSON parse errors, fall back to default message
        }
        setError(message);
        setPassword("");
        setLoading(false);
      }
    } catch (err) {
      console.error("Admin login error:", err);
      setError("An error occurred during login. Please try again.");
      setPassword("");
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-white flex flex-col">
      <Header />

      <section className="flex-grow flex items-center justify-center py-12 lg:py-20 bg-gradient-to-b from-blue-50/20 to-white px-4 relative">
        {/* Home Button */}
        <Link
          to="/"
          className="absolute top-4 left-4 flex items-center gap-2 px-3 py-2 rounded-lg text-foreground/70 hover:text-foreground hover:bg-white/50 transition-colors"
        >
          <Home className="w-4 h-4" />
          <span className="text-sm font-medium">Home</span>
        </Link>

        <div className="w-full max-w-md">
          <div className="bg-white rounded-lg border border-border/10 p-8 space-y-6">
            <div className="space-y-2 text-center">
              <h1 className="text-3xl font-bold text-foreground">
                Admin Portal
              </h1>
              <p className="text-foreground/70">
                Enter your credentials to access submissions
              </p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-sm font-semibold text-foreground mb-2">
                  Email Address
                </label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="your.email@itmethods.com"
                  className="w-full px-4 py-3 border border-border/15 rounded-lg focus:outline-none focus:border-primary"
                  disabled={loading}
                />
              </div>

              <div>
                <label className="block text-sm font-semibold text-foreground mb-2">
                  Password
                </label>
                <div className="relative">
                  <input
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter password"
                    className="w-full px-4 py-3 border border-border/15 rounded-lg focus:outline-none focus:border-primary"
                    disabled={loading}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-foreground/60 hover:text-foreground transition-colors"
                  >
                    {showPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              {error && (
                <div className="flex items-start gap-3 p-4 bg-red-50 border border-red-200 rounded-lg">
                  <AlertCircle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
                  <p className="text-sm text-red-700">{error}</p>
                </div>
              )}

              <Button
                type="submit"
                disabled={loading || !email || !password}
                className="w-full font-semibold"
              >
                {loading ? "Verifying..." : "Access Admin Portal"}
              </Button>
            </form>

            <div className="text-xs text-foreground/50 text-center">
              Only @itmethods.com email addresses can access this portal
            </div>
          </div>
        </div>
      </section>

      <Footer />
    </div>
  );
}
