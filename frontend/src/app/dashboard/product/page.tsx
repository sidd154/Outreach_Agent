"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  CardDescription,
} from "@/components/ui/card";
import { toast } from "sonner";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Eye,
  Loader2,
  Mail,
  Database,
  Sparkles,
  PlusCircle,
} from "lucide-react";

export default function ProductSettingsPage() {
  const [workspace, setWorkspace] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [leads, setLeads] = useState<any[]>([]);
  const [generating, setGenerating] = useState(false);

  const [ollamaKey, setOllamaKey] = useState("");
  const [resendKey, setResendKey] = useState("");
  const [verifyingResend, setVerifyingResend] = useState(false);
  const [verifyingOllama, setVerifyingOllama] = useState(false);

  // Saving states per field for auto-save feedback
  const [savingFields, setSavingFields] = useState<Record<string, string>>({});

  useEffect(() => {
    async function load() {
      let key = localStorage.getItem("workspaceApiKey");
      try {
        if (!key) {
          const res = await api.workspace.init("Default Workspace");
          localStorage.setItem("workspaceApiKey", res.api_key);
        }
        const ws = await api.workspace.get();
        setWorkspace(ws);
        try {
          const lList = await api.leads.list();
          setLeads(lList);
        } catch {}
      } catch (e: any) {
        if (e.status === 401) {
          try {
            const res = await api.workspace.init("Default Workspace");
            localStorage.setItem("workspaceApiKey", res.api_key);
            const ws = await api.workspace.get();
            setWorkspace(ws);
            try {
              const lList = await api.leads.list();
              setLeads(lList);
            } catch {}
            toast.success("Session restored");
          } catch {
            toast.error(
              "Critical authentication error. Please refresh the page.",
            );
          }
        } else {
          toast.error("Failed to load workspace configuration");
        }
      } finally {
        setLoading(false);
      }
    }
    load();
  }, []);

  const handleUpdateField = async (field: string, value: any) => {
    setSavingFields((prev) => ({ ...prev, [field]: "saving" }));
    try {
      const updated = await api.workspace.update({ [field]: value });
      setWorkspace(updated);
      setSavingFields((prev) => ({ ...prev, [field]: "saved" }));
      setTimeout(() => {
        setSavingFields((prev) => {
          const copy = { ...prev };
          delete copy[field];
          return copy;
        });
      }, 2000);

      // Prompt to regenerate if custom paragraph instructions are modified
      if (
        field === "first_para_instructions" ||
        field === "second_para_instructions"
      ) {
        const generatedLeads = leads.filter((l) => l.status === "generated");
        if (generatedLeads.length > 0) {
          const confirmRegen = window.confirm(
            `You have updated your AI copywriting instructions. Would you like to automatically regenerate email drafts for your ${generatedLeads.length} existing leads using these new instructions?`,
          );
          if (confirmRegen) {
            setGenerating(true);
            try {
              const leadIds = generatedLeads.map((l) => l.id);
              await api.generate.batch({ lead_ids: leadIds, variations: 1 });
              toast.success(
                `Started regeneration for ${leadIds.length} leads in the background!`,
              );
              setLeads((prev) =>
                prev.map((l) => {
                  if (l.status === "generated") {
                    return { ...l, status: "researching" };
                  }
                  return l;
                }),
              );
            } catch (e: any) {
              toast.error(e.message || "Failed to trigger regeneration");
            } finally {
              setGenerating(false);
            }
          }
        }
      }
    } catch {
      setSavingFields((prev) => ({ ...prev, [field]: "error" }));
      toast.error(`Failed to save ${field.replace("_", " ")}`);
    }
  };

  const handleFieldChange = (field: string, value: any) => {
    setWorkspace((prev: any) => (prev ? { ...prev, [field]: value } : prev));
  };

  const handleGenerate = async () => {
    const actionableLeads = leads
      .filter((l) => ["new", "rejected", "researching"].includes(l.status))
      .map((l) => l.id);

    if (actionableLeads.length === 0) {
      toast.info("No new or eligible leads found. Please import leads first!");
      return;
    }

    setGenerating(true);
    try {
      await api.generate.batch({ lead_ids: actionableLeads, variations: 1 });
      toast.success(
        `Started research & email generation for ${actionableLeads.length} leads in the background!`,
      );
      // Update local leads to 'researching'
      setLeads((prev) =>
        prev.map((l) => {
          if (["new", "rejected", "researching"].includes(l.status)) {
            return { ...l, status: "researching" };
          }
          return l;
        }),
      );
    } catch (e: any) {
      toast.error(e.message || "Failed to generate emails");
    } finally {
      setGenerating(false);
    }
  };

  const handleSaveResendKey = async () => {
    const key = resendKey.trim();
    if (!key) return;
    setVerifyingResend(true);
    try {
      const res = await api.workspace.verifyResend(key);
      if (res.valid) {
        toast.success("Resend API key verified and saved");
        setResendKey("");
        const ws = await api.workspace.get();
        setWorkspace(ws);
      } else {
        toast.error(res.message || "Invalid Resend API key");
      }
    } catch (e: any) {
      toast.error(e.message || "Could not verify the Resend API key");
    } finally {
      setVerifyingResend(false);
    }
  };

  const handleVerifyOllama = async () => {
    setVerifyingOllama(true);
    try {
      const res = await api.workspace.verifyOllama({
        api_key: ollamaKey.trim() || undefined,
        base_url: workspace?.ollama_base_url || undefined,
        model: workspace?.ollama_model || undefined,
      });
      if (res.valid) {
        toast.success(res.message || "Ollama credentials verified");
        setOllamaKey("");
        const ws = await api.workspace.get();
        setWorkspace(ws);
      } else {
        toast.error(res.message || "Ollama verification failed");
      }
    } catch (e: any) {
      toast.error(e.message || "Could not verify Ollama credentials");
    } finally {
      setVerifyingOllama(false);
    }
  };

  const handleSeedDemoLeads = async () => {
    try {
      const res = await api.workspace.seedDemoLeads();
      if (res.added > 0) {
        toast.success(`Successfully added ${res.added} demo leads!`);
      } else {
        toast.info("Demo leads are already loaded in the workspace.");
      }
    } catch {
      toast.error("Failed to seed demo leads");
    }
  };

  const renderSaveIndicator = (field: string) => {
    const state = savingFields[field];
    if (!state) return null;
    if (state === "saving")
      return (
        <span className="text-[10px] text-blue-500 animate-pulse ml-2">
          Saving...
        </span>
      );
    if (state === "saved")
      return <span className="text-[10px] text-green-500 ml-2">Saved</span>;
    if (state === "error")
      return <span className="text-[10px] text-red-500 ml-2">Error</span>;
    return null;
  };

  if (loading)
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <Loader2 className="w-8 h-8 text-primary animate-spin" />
      </div>
    );

  return (
    <div className="p-8 space-y-8 max-w-5xl mx-auto bg-background min-h-screen">
      <div className="flex justify-between items-center border-b pb-6">
        <div>
          <h1 className="text-3xl font-extrabold tracking-tight text-primary">
            Outreach Settings
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Configure Resend, your AI provider, access, and product details
          </p>
        </div>
        <Button
          onClick={handleSeedDemoLeads}
          variant="outline"
          className="flex items-center gap-2 border-primary/20 hover:border-primary/50 transition-all"
        >
          <PlusCircle className="w-4 h-4 text-primary" /> Load Demo Leads
        </Button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
        {/* Left Hand: Workspace Access */}
        <div className="space-y-8">
          {/* Login & Security Card */}
          <Card className="border border-muted/80 shadow-md">
            <CardHeader className="space-y-1">
              <CardTitle className="text-lg flex items-center gap-2">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="text-red-500"
                >
                  <rect
                    x="3"
                    y="11"
                    width="18"
                    height="11"
                    rx="2"
                    ry="2"
                  ></rect>
                  <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                </svg>
                Workspace Login Settings
              </CardTitle>
              <CardDescription>
                Configure the login credentials used to access the dashboard
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1">
                <Label htmlFor="login_email" className="text-xs">
                  Login Email {renderSaveIndicator("login_email")}
                </Label>
                <Input
                  id="login_email"
                  defaultValue={
                    workspace?.login_email || "pixelstudios@gmail.com"
                  }
                  placeholder="admin@domain.com"
                  onBlur={(e) =>
                    handleUpdateField("login_email", e.target.value)
                  }
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="login_password" className="text-xs">
                  Login Password {renderSaveIndicator("login_password")}
                </Label>
                <Input
                  id="login_password"
                  type="password"
                  defaultValue={
                    workspace?.login_password || "PixelOutreach!2026"
                  }
                  placeholder="Enter new login password"
                  onBlur={(e) =>
                    handleUpdateField("login_password", e.target.value)
                  }
                />
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Right Hand: AI Config & Product details */}
        <div className="space-y-8">
          {/* Resend sending and receiving */}
          <Card className="border border-muted/80 shadow-md">
            <CardHeader className="space-y-1">
              <div className="flex justify-between items-center">
                <CardTitle className="text-lg flex items-center gap-2">
                  <Mail className="w-5 h-5 text-blue-500" /> Resend
                </CardTitle>
                {workspace?.resend_configured && (
                  <span className="text-[10px] font-medium text-green-700 bg-green-500/15 px-2 py-0.5 rounded-full">
                    Connected
                  </span>
                )}
              </div>
              <CardDescription>
                Sends outreach through Resend and receives replies by webhook.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1">
                <Label htmlFor="resend_from_email" className="text-xs">
                  From Email {renderSaveIndicator("resend_from_email")}
                </Label>
                <Input
                  id="resend_from_email"
                  value={workspace?.resend_from_email || ""}
                  placeholder="hi@yourdomain.com"
                  onChange={(e) =>
                    handleFieldChange("resend_from_email", e.target.value)
                  }
                  onBlur={(e) =>
                    handleUpdateField("resend_from_email", e.target.value)
                  }
                />
                <p className="text-[11px] text-muted-foreground">
                  Must be on a domain verified in Resend. Replies to this
                  address arrive through the inbound webhook.
                </p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="resend_from_name" className="text-xs">
                  From Name {renderSaveIndicator("resend_from_name")}
                </Label>
                <Input
                  id="resend_from_name"
                  value={workspace?.resend_from_name || ""}
                  placeholder="Your name or company"
                  onChange={(e) =>
                    handleFieldChange("resend_from_name", e.target.value)
                  }
                  onBlur={(e) =>
                    handleUpdateField("resend_from_name", e.target.value)
                  }
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="resend_api_key" className="text-xs">
                  Resend API Key
                  {workspace?.resend_configured && (
                    <span className="text-[10px] text-muted-foreground">
                      {" "}
                      •••••••• (Saved)
                    </span>
                  )}
                </Label>
                <div className="flex gap-2">
                  <Input
                    id="resend_api_key"
                    type="password"
                    value={resendKey}
                    placeholder="re_..."
                    onChange={(e) => setResendKey(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleSaveResendKey();
                    }}
                  />
                  <Button
                    variant="secondary"
                    onClick={handleSaveResendKey}
                    disabled={!resendKey.trim() || verifyingResend}
                  >
                    {verifyingResend ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      "Verify & Save"
                    )}
                  </Button>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Create a key at resend.com/api-keys. The key is encrypted
                  before it is stored.
                </p>
              </div>
            </CardContent>
          </Card>

          {/* OpenAI AI Card */}
          <Card className="border border-muted/80 shadow-md">
            <CardHeader className="space-y-1">
              <div className="flex justify-between items-center">
                <CardTitle className="text-lg flex items-center gap-2">
                  <Sparkles className="w-5 h-5 text-yellow-500" /> AI Engine
                  Configuration
                </CardTitle>
              </div>
              <CardDescription>
                Select the AI copywriting and reply generation model
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1">
                <Label htmlFor="llm_provider" className="text-xs">
                  AI Provider {renderSaveIndicator("llm_provider")}
                </Label>
                <select
                  id="llm_provider"
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring text-foreground"
                  value={workspace?.llm_provider || "openai"}
                  onChange={(e) =>
                    handleUpdateField("llm_provider", e.target.value)
                  }
                >
                  <option value="openai" className="bg-card text-foreground">
                    OpenAI
                  </option>
                  <option value="ollama" className="bg-card text-foreground">
                    Ollama (local or cloud)
                  </option>
                </select>
              </div>

              {(workspace?.llm_provider || "openai") === "ollama" ? (
                <>
                  <div className="space-y-1">
                    <Label htmlFor="ollama_base_url" className="text-xs">
                      Ollama Base URL {renderSaveIndicator("ollama_base_url")}
                    </Label>
                    <Input
                      id="ollama_base_url"
                      value={workspace?.ollama_base_url || ""}
                      placeholder="http://127.0.0.1:11434"
                      onChange={(e) =>
                        handleFieldChange("ollama_base_url", e.target.value)
                      }
                      onBlur={(e) =>
                        handleUpdateField("ollama_base_url", e.target.value)
                      }
                    />
                    <p className="text-[11px] text-muted-foreground">
                      OpenAI-compatible endpoint. /v1 is appended automatically.
                    </p>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="ollama_model" className="text-xs">
                      Ollama Model {renderSaveIndicator("ollama_model")}
                    </Label>
                    <select
                      id="ollama_model"
                      className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring text-foreground"
                      value={workspace?.ollama_model || "glm-5.3"}
                      onChange={(e) =>
                        handleUpdateField("ollama_model", e.target.value)
                      }
                    >
                      <option
                        value="glm-5.3"
                        className="bg-card text-foreground"
                      >
                        glm-5.3
                      </option>
                      <option
                        value="deepseek-v4.1-flash"
                        className="bg-card text-foreground"
                      >
                        deepseek-v4.1-flash
                      </option>
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="ollama_api_key" className="text-xs">
                      Ollama API Key {renderSaveIndicator("ollama_api_key")}
                      {workspace?.ollama_configured && (
                        <span className="text-[10px] text-muted-foreground">
                          {" "}
                          •••••••• (Saved)
                        </span>
                      )}
                    </Label>
                    <div className="flex gap-2">
                      <Input
                        id="ollama_api_key"
                        type="password"
                        value={ollamaKey}
                        placeholder="Ollama Cloud API key"
                        onChange={(e) => setOllamaKey(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handleVerifyOllama();
                        }}
                      />
                      <Button
                        variant="secondary"
                        onClick={handleVerifyOllama}
                        disabled={verifyingOllama}
                      >
                        {verifyingOllama ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          "Verify & Save"
                        )}
                      </Button>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      For Ollama Cloud use https://ollama.com and paste your API
                      key. Leave the key empty for a local Ollama server.
                    </p>
                  </div>
                </>
              ) : (
                <div className="space-y-1">
                  <Label htmlFor="openai_model" className="text-xs">
                    AI Model {renderSaveIndicator("openai_model")}
                  </Label>
                  <Input
                    id="openai_model"
                    value={workspace?.openai_model || ""}
                    placeholder="gpt-4o-mini"
                    onChange={(e) =>
                      handleFieldChange("openai_model", e.target.value)
                    }
                    onBlur={(e) =>
                      handleUpdateField("openai_model", e.target.value)
                    }
                  />
                  <p className="text-[11px] text-muted-foreground">
                    Reads OPENAI_API_KEY from the server environment.
                  </p>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Product Identity Card */}
          <Card className="border border-muted/80 shadow-md">
            <CardHeader className="space-y-1">
              <CardTitle className="text-lg flex items-center gap-2">
                <Database className="w-5 h-5 text-emerald-500" /> Product /
                Service Details
              </CardTitle>
              <CardDescription>
                Configure the product or service details used by copywriters
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1">
                <Label htmlFor="workspace_name" className="text-xs">
                  Workspace / Company Name {renderSaveIndicator("name")}
                </Label>
                <Input
                  id="workspace_name"
                  value={workspace?.name || ""}
                  placeholder="e.g. Pixel Studios"
                  onChange={(e) => handleFieldChange("name", e.target.value)}
                  onBlur={(e) => handleUpdateField("name", e.target.value)}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="product_name" className="text-xs">
                    Product / Service Name {renderSaveIndicator("product_name")}
                  </Label>
                  <Input
                    id="product_name"
                    value={workspace?.product_name || ""}
                    placeholder="SaaS Product or Agency Service"
                    onChange={(e) =>
                      handleFieldChange("product_name", e.target.value)
                    }
                    onBlur={(e) =>
                      handleUpdateField("product_name", e.target.value)
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="product_website" className="text-xs">
                    Website {renderSaveIndicator("product_website")}
                  </Label>
                  <Input
                    id="product_website"
                    value={workspace?.product_website || ""}
                    placeholder="https://company.com"
                    onChange={(e) =>
                      handleFieldChange("product_website", e.target.value)
                    }
                    onBlur={(e) =>
                      handleUpdateField("product_website", e.target.value)
                    }
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="product_phone" className="text-xs">
                    Phone {renderSaveIndicator("product_phone")}
                  </Label>
                  <Input
                    id="product_phone"
                    value={workspace?.product_phone || ""}
                    placeholder="+1 (555) 000-0000"
                    onChange={(e) =>
                      handleFieldChange("product_phone", e.target.value)
                    }
                    onBlur={(e) =>
                      handleUpdateField("product_phone", e.target.value)
                    }
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="product_demo_link" className="text-xs">
                    Calendly / Booking Link{" "}
                    {renderSaveIndicator("product_demo_link")}
                  </Label>
                  <Input
                    id="product_demo_link"
                    value={workspace?.product_demo_link || ""}
                    placeholder="https://calendly.com/booking"
                    onChange={(e) =>
                      handleFieldChange("product_demo_link", e.target.value)
                    }
                    onBlur={(e) =>
                      handleUpdateField("product_demo_link", e.target.value)
                    }
                  />
                </div>
              </div>

              <div className="space-y-1">
                <Label htmlFor="tone" className="text-xs">
                  Email Tone {renderSaveIndicator("tone")}
                </Label>
                <Input
                  id="tone"
                  value={workspace?.tone || ""}
                  placeholder="formal and respectful"
                  onChange={(e) => handleFieldChange("tone", e.target.value)}
                  onBlur={(e) => handleUpdateField("tone", e.target.value)}
                />
              </div>
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Live Email Template structure preview */}
      <Card className="border border-muted/80 shadow-md bg-muted/5">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
          <div>
            <CardTitle className="text-lg flex items-center gap-2">
              <Eye className="w-5 h-5 text-purple-500" /> Live Email Template
              Structure Preview
            </CardTitle>
            <CardDescription>
              Tweak your custom instructions and salutation sign-off directly
              inside the preview template, then trigger email generation.
            </CardDescription>
          </div>
          <Badge className="bg-purple-100 text-purple-700 hover:bg-purple-200 border-none">
            Live Editor
          </Badge>
        </CardHeader>
        <CardContent className="space-y-6">
          <Tabs defaultValue="first-email" className="w-full">
            <TabsList className="grid w-full grid-cols-2 max-w-xs mx-auto mb-4 bg-muted p-1 rounded-xl">
              <TabsTrigger
                value="first-email"
                className="text-sm py-1.5 rounded-lg"
              >
                First Email
              </TabsTrigger>
              <TabsTrigger
                value="followup-email"
                className="text-sm py-1.5 rounded-lg"
              >
                Follow-up Email
              </TabsTrigger>
            </TabsList>

            <TabsContent value="first-email" className="space-y-4">
              <div className="rounded-xl border border-muted bg-card shadow-inner p-6 space-y-4 font-mono text-sm leading-relaxed text-foreground select-none max-w-3xl mx-auto">
                {/* Subject */}
                <div className="flex items-center gap-2 border-b pb-2">
                  <span className="text-muted-foreground font-semibold shrink-0">
                    Subject:{" "}
                  </span>
                  <Input
                    id="product_name"
                    className="flex-1 h-7 text-sm font-sans bg-transparent border-none focus-visible:ring-1 focus-visible:ring-primary py-0"
                    value={workspace?.product_name || ""}
                    placeholder="Product Name"
                    onChange={(e) =>
                      handleFieldChange("product_name", e.target.value)
                    }
                    onBlur={(e) =>
                      handleUpdateField("product_name", e.target.value)
                    }
                  />
                  <span className="text-foreground shrink-0 font-sans">
                    - Quick Question
                  </span>
                  {renderSaveIndicator("product_name")}
                </div>

                {/* Body */}
                <div className="space-y-4 font-sans text-base text-foreground/90">
                  <p>Hi [Recipient Name],</p>

                  {/* Paragraph 1 Prompt Textarea */}
                  <div className="space-y-1 bg-purple-50/30 border border-purple-100/50 rounded-lg p-3">
                    <div className="flex justify-between items-center text-[11px] font-semibold text-purple-600">
                      <span>
                        Paragraph 1: Personalized Hook AI Prompt{" "}
                        {renderSaveIndicator("first_para_instructions")}
                      </span>
                    </div>
                    <Textarea
                      id="first_para_instructions"
                      className="w-full h-16 text-sm font-sans bg-background border-purple-200 focus-visible:ring-purple-400 leading-relaxed"
                      value={workspace?.first_para_instructions || ""}
                      placeholder="E.g., Write a short, highly personalized 1-sentence hook referencing their main header or recent accomplishments."
                      onChange={(e) =>
                        handleFieldChange(
                          "first_para_instructions",
                          e.target.value,
                        )
                      }
                      onBlur={(e) =>
                        handleUpdateField(
                          "first_para_instructions",
                          e.target.value,
                        )
                      }
                    />
                  </div>

                  {/* Paragraph 2 Prompt Textarea */}
                  <div className="space-y-1 bg-purple-50/30 border border-purple-100/50 rounded-lg p-3">
                    <div className="flex justify-between items-center text-[11px] font-semibold text-purple-600">
                      <span>
                        Paragraph 2: Value Pitch / Offer AI Prompt{" "}
                        {renderSaveIndicator("second_para_instructions")}
                      </span>
                    </div>
                    <Textarea
                      id="second_para_instructions"
                      className="w-full h-20 text-sm font-sans bg-background border-purple-200 focus-visible:ring-purple-400 leading-relaxed"
                      value={workspace?.second_para_instructions || ""}
                      placeholder="E.g., Pitch our SaaS solution in 1-2 sentences. Highlight how we solve their core industry pain points."
                      onChange={(e) =>
                        handleFieldChange(
                          "second_para_instructions",
                          e.target.value,
                        )
                      }
                      onBlur={(e) =>
                        handleUpdateField(
                          "second_para_instructions",
                          e.target.value,
                        )
                      }
                    />
                  </div>

                  {/* Paragraph 3 Prompt Input (CTA) */}
                  <div className="space-y-1 bg-purple-50/30 border border-purple-100/50 rounded-lg p-3">
                    <div className="flex justify-between items-center text-[11px] font-semibold text-purple-600">
                      <span>
                        Paragraph 3: Call to Action (CTA){" "}
                        {renderSaveIndicator("cta")}
                      </span>
                    </div>
                    <Input
                      id="cta"
                      className="w-full h-8 text-sm font-sans bg-background border-purple-200 focus-visible:ring-purple-400"
                      value={workspace?.cta || ""}
                      placeholder="E.g., Would you be open to a brief call this week?"
                      onChange={(e) => handleFieldChange("cta", e.target.value)}
                      onBlur={(e) => handleUpdateField("cta", e.target.value)}
                    />
                  </div>

                  {/* Complete Signature Block Textarea */}
                  <div className="space-y-1 bg-muted/30 border rounded-lg p-3 pt-2">
                    <div className="flex justify-between items-center text-[11px] font-semibold text-muted-foreground mb-1">
                      <span>
                        Email Signature Block (Literal Output){" "}
                        {renderSaveIndicator("email_signoff")}
                      </span>
                    </div>
                    <Textarea
                      id="email_signoff"
                      className="w-full h-24 text-sm font-sans bg-background border-input focus-visible:ring-primary leading-relaxed"
                      value={workspace?.email_signoff || ""}
                      placeholder="Best regards,&#10;[Sender Name]&#10;[Company Name]&#10;www.website.com | +1 555-555-5555"
                      onChange={(e) =>
                        handleFieldChange("email_signoff", e.target.value)
                      }
                      onBlur={(e) =>
                        handleUpdateField("email_signoff", e.target.value)
                      }
                    />
                  </div>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="followup-email" className="space-y-4">
              <div className="rounded-xl border border-muted bg-card shadow-inner p-6 space-y-4 font-mono text-sm leading-relaxed text-foreground select-none max-w-3xl mx-auto">
                {/* Subject */}
                <div className="flex items-center gap-2 border-b pb-2">
                  <span className="text-muted-foreground font-semibold shrink-0">
                    Subject:{" "}
                  </span>
                  <span className="text-foreground font-sans">
                    Re: {workspace?.product_name || "[Product Name]"} - Quick
                    Question
                  </span>
                </div>

                {/* Body */}
                <div className="space-y-4 font-sans text-base text-foreground/90">
                  <p>Hi [Recipient Name],</p>

                  {/* Follow-up Prompt Textarea */}
                  <div className="space-y-1 bg-purple-50/30 border border-purple-100/50 rounded-lg p-3">
                    <div className="flex justify-between items-center text-[11px] font-semibold text-purple-600">
                      <span>
                        Follow-up Email AI Instructions{" "}
                        {renderSaveIndicator("followup_instructions")}
                      </span>
                    </div>
                    <Textarea
                      id="followup_instructions"
                      className="w-full h-24 text-sm font-sans bg-background border-purple-200 focus-visible:ring-purple-400 leading-relaxed"
                      value={workspace?.followup_instructions || ""}
                      placeholder="E.g., Keep follow-up emails under 50 words, reference their lack of response politely, offer Tuesday/Thursday options..."
                      onChange={(e) =>
                        handleFieldChange(
                          "followup_instructions",
                          e.target.value,
                        )
                      }
                      onBlur={(e) =>
                        handleUpdateField(
                          "followup_instructions",
                          e.target.value,
                        )
                      }
                    />
                  </div>

                  {/* Dynamic Signature Block (Shared with first email) */}
                  <div className="p-3 bg-muted/20 border rounded-lg text-sm text-foreground/80 whitespace-pre-wrap select-none mt-2">
                    <div className="text-[10px] uppercase font-bold text-muted-foreground tracking-wider mb-2">
                      Shared Email Signature
                    </div>
                    {workspace?.email_signoff || "Best regards,"}
                  </div>
                </div>
              </div>
            </TabsContent>
          </Tabs>

          {/* Integrated Generate Button */}
          <div className="pt-4 border-t flex justify-center">
            <Button
              onClick={handleGenerate}
              disabled={
                generating ||
                leads.filter((l) =>
                  ["new", "rejected", "researching"].includes(l.status),
                ).length === 0
              }
              className="bg-purple-600 hover:bg-purple-700 text-white font-medium shadow-md transition-all flex items-center gap-2 px-6"
            >
              {generating ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" /> Generating...
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4" />
                  Generate Emails (
                  {
                    leads.filter((l) =>
                      ["new", "rejected", "researching"].includes(l.status),
                    ).length
                  }{" "}
                  Leads)
                </>
              )}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Description & Instructions (Full Width) */}
      <Card className="border border-muted/80 shadow-md">
        <CardHeader>
          <CardTitle className="text-lg">Context & Instructions</CardTitle>
          <CardDescription>
            Refined parameters to format emails and provide contextual guidance
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1">
            <Label htmlFor="product_description" className="text-xs">
              Product / Service Description{" "}
              {renderSaveIndicator("product_description")}
            </Label>
            <Textarea
              id="product_description"
              className="h-28 leading-relaxed"
              value={workspace?.product_description || ""}
              placeholder="Describe your service capabilities, target pain points solved, rates/packages, and differentiators..."
              onChange={(e) =>
                handleFieldChange("product_description", e.target.value)
              }
              onBlur={(e) =>
                handleUpdateField("product_description", e.target.value)
              }
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

// Badge helper to match shadcn badge
function Badge({
  children,
  variant = "default",
  className = "",
}: {
  children: React.ReactNode;
  variant?: "default" | "secondary" | "outline";
  className?: string;
}) {
  const base =
    "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2";
  const variants = {
    default:
      "border-transparent bg-primary text-primary-foreground shadow hover:bg-primary/80",
    secondary:
      "border-transparent bg-secondary text-secondary-foreground hover:bg-secondary/80",
    outline:
      "text-foreground border border-input hover:bg-accent hover:text-accent-foreground",
  };
  return (
    <span className={`${base} ${variants[variant]} ${className}`}>
      {children}
    </span>
  );
}
