#include "OpfHome.hpp"

#include <cctype>
#include <string>
#include <vector>

#include <boost/filesystem/operations.hpp>
#include <boost/log/trivial.hpp>
#include <boost/system/error_code.hpp>
#include <wx/filename.h>
#include <wx/simplebook.h>
#include <wx/sizer.h>
#include <wx/stattext.h>
#include <wx/stdpaths.h>
#include <wx/webview.h>

#include "GUI_App.hpp"
#include "I18N.hpp"
#include "MainFrame.hpp"
#include "Widgets/Button.hpp"
#include "Widgets/Label.hpp"
#include "Widgets/TextInput.hpp"
#include "Widgets/WebView.hpp"
#include "libslic3r/AppConfig.hpp"
#include "wxExtensions.hpp"

namespace Slic3r {
namespace GUI {

namespace {

const wxString MAKERWORLD = "https://makerworld.com/en";
const wxString PRINTABLES = "https://www.printables.com/";

// The site's own search page for these words, percent-escaped as UTF-8.
wxString search_url(bool makerworld, const wxString& query)
{
    wxString escaped;
    for (const char ch : query.utf8_string()) {
        const unsigned char b = static_cast<unsigned char>(ch);
        if (std::isalnum(b) || b == '-' || b == '_' || b == '.' || b == '~')
            escaped += wxUniChar(b);
        else
            escaped += wxString::Format("%%%02X", b);
    }
    return makerworld ? "https://makerworld.com/en/search/models?keyword=" + escaped : "https://www.printables.com/search/models?q=" + escaped;
}

bool is_model_file(const wxString& url)
{
    const wxString path = url.BeforeFirst('?').Lower();
    return path.EndsWith(".stl") || path.EndsWith(".3mf") || path.EndsWith(".obj") || path.EndsWith(".step") || path.EndsWith(".stp");
}

} // namespace

OpfHome::OpfHome(wxWindow* parent) : wxPanel(parent, wxID_ANY, wxDefaultPosition, wxDefaultSize)
{
    // Orca's palette, light or dark; every panel gets its colour before its widgets are made.
    const bool     dark      = wxGetApp().dark_mode();
    const wxColour page_bg   = dark ? wxColour("#2D2D31") : *wxWHITE;
    const wxColour menu_bg   = dark ? wxColour("#242428") : wxColour("#F7F7F7");
    const wxColour text      = dark ? wxColour("#EFEFF0") : wxColour("#262E30");
    const wxColour text_soft = dark ? wxColour("#9A9A9F") : wxColour("#6B6B6B");
    SetBackgroundColour(page_bg);
    auto* main = new wxBoxSizer(wxHORIZONTAL);

    // The menu on the left, as in Bambu Studio's Home.
    auto* menu       = new wxPanel(this);
    menu->SetBackgroundColour(menu_bg);
    auto* menu_sizer = new wxBoxSizer(wxVERTICAL);
    auto  item       = [&](const wxString& label, Page page) {
        auto* b = new Button(menu, label);
        b->SetStyle(ButtonStyle::Regular, ButtonType::Expanded);
        b->Bind(wxEVT_BUTTON, [this, page](wxCommandEvent&) { show_page(page); });
        menu_sizer->Add(b, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, FromDIP(10));
        return b;
    };
    m_menu_recent     = item(_L("Recently opened"), Page::Recent);
    auto* online_head = new wxStaticText(menu, wxID_ANY, _L("Online models"));
    online_head->SetFont(Label::Body_12);
    online_head->SetBackgroundColour(menu_bg);
    online_head->SetForegroundColour(text_soft);
    menu_sizer->Add(online_head, 0, wxLEFT | wxTOP, FromDIP(16));
    m_menu_makerworld = item("MakerWorld", Page::MakerWorld);
    m_menu_printables = item("Printables", Page::Printables);
    menu->SetSizer(menu_sizer);
    menu->SetMinSize(wxSize(FromDIP(200), -1));
    main->Add(menu, 0, wxEXPAND);

    m_book = new wxSimplebook(this);
    m_book->SetBackgroundColour(page_bg);

    // Recently opened: the projects from File > Recent projects, newest first.
    m_recent = new wxPanel(m_book);
    m_recent->SetBackgroundColour(page_bg);
    auto* recent_sizer = new wxBoxSizer(wxVERTICAL);
    auto* recent_title = new wxStaticText(m_recent, wxID_ANY, _L("Recently opened"));
    recent_title->SetFont(Label::Head_16);
    recent_title->SetBackgroundColour(page_bg);
    recent_title->SetForegroundColour(text);
    recent_sizer->Add(recent_title, 0, wxALL, FromDIP(20));
    m_recent_list = new wxBoxSizer(wxVERTICAL);
    recent_sizer->Add(m_recent_list, 1, wxEXPAND | wxLEFT | wxRIGHT, FromDIP(20));
    m_recent->SetSizer(recent_sizer);
    m_book->AddPage(m_recent, "");

    // Online models: back, forward, refresh and one search bar for both sites, over the site itself.
    m_online = new wxPanel(m_book);
    m_online->SetBackgroundColour(page_bg);
    auto* online_sizer = new wxBoxSizer(wxVERTICAL);
    auto* bar          = new wxBoxSizer(wxHORIZONTAL);
    auto  control      = [&](const char* icon, const wxString& tip) {
        auto* b = new ScalableButton(m_online, wxID_ANY, icon, wxEmptyString, wxDefaultSize, wxDefaultPosition, wxBU_EXACTFIT | wxNO_BORDER, true);
        b->SetBackgroundColour(page_bg);
        b->SetToolTip(tip);
        bar->Add(b, 0, wxALIGN_CENTER_VERTICAL | wxLEFT, FromDIP(12));
        return b;
    };
    m_back    = control("mall_control_back", _L("Back"));
    m_forward = control("mall_control_forward", _L("Forward"));
    m_refresh = control("mall_control_refresh", _L("Refresh"));
    m_back->Bind(wxEVT_BUTTON, [this](wxCommandEvent&) { if (m_browser && m_browser->CanGoBack()) m_browser->GoBack(); });
    m_forward->Bind(wxEVT_BUTTON, [this](wxCommandEvent&) { if (m_browser && m_browser->CanGoForward()) m_browser->GoForward(); });
    m_refresh->Bind(wxEVT_BUTTON, [this](wxCommandEvent&) { if (m_browser) m_browser->Reload(); });
    m_search = new TextInput(m_online, "", "", "", wxDefaultPosition, wxSize(FromDIP(420), -1), wxTE_PROCESS_ENTER);
    m_search->GetTextCtrl()->SetHint(_L("Search models"));
    m_search->Bind(wxEVT_TEXT_ENTER, [this](wxCommandEvent&) { search(); });
    bar->Add(m_search, 0, wxALIGN_CENTER_VERTICAL | wxLEFT, FromDIP(16));
    auto* go = new Button(m_online, _L("Search"));
    go->SetStyle(ButtonStyle::Confirm, ButtonType::Window);
    go->Bind(wxEVT_BUTTON, [this](wxCommandEvent&) { search(); });
    bar->Add(go, 0, wxALIGN_CENTER_VERTICAL | wxLEFT, FromDIP(8));
    online_sizer->Add(bar, 0, wxEXPAND | wxTOP | wxBOTTOM, FromDIP(8));
    m_browser = WebView::CreateWebView(m_online, "");
    if (m_browser) {
        m_browser->Bind(wxEVT_WEBVIEW_NAVIGATING, &OpfHome::on_navigating, this);
        m_browser->Bind(wxEVT_WEBVIEW_NEWWINDOW, &OpfHome::on_new_window, this);
        online_sizer->Add(m_browser, 1, wxEXPAND);
    }
    m_online->SetSizer(online_sizer);
    m_book->AddPage(m_online, "");

    main->Add(m_book, 1, wxEXPAND);
    SetSizer(main);
    show_page(Page::Recent);
}

OpfHome::~OpfHome()
{
    SetEvtHandlerEnabled(false);
    if (m_browser) {
        m_browser->Destroy();
        m_browser = nullptr;
    }
}

bool OpfHome::Show(bool show)
{
    if (show && m_page == Page::Recent)
        fill_recent();
    return wxPanel::Show(show);
}

void OpfHome::show_page(Page page)
{
    m_page = page;
    m_menu_recent->SetStyle(page == Page::Recent ? ButtonStyle::Confirm : ButtonStyle::Regular, ButtonType::Expanded);
    m_menu_makerworld->SetStyle(page == Page::MakerWorld ? ButtonStyle::Confirm : ButtonStyle::Regular, ButtonType::Expanded);
    m_menu_printables->SetStyle(page == Page::Printables ? ButtonStyle::Confirm : ButtonStyle::Regular, ButtonType::Expanded);
    if (page == Page::Recent) {
        fill_recent();
        m_book->SetSelection(0);
        return;
    }
    m_book->SetSelection(1);
    if (!m_browser)
        return;
    const bool makerworld = page == Page::MakerWorld;
    // The search carries over: switching site shows that site's results for the same words.
    const wxString query = m_search->GetTextCtrl()->GetValue().Trim().Trim(false);
    WebView::LoadUrl(m_browser, query.empty() ? (makerworld ? MAKERWORLD : PRINTABLES) : search_url(makerworld, query));
}

void OpfHome::search()
{
    if (m_page == Page::Recent)
        show_page(Page::MakerWorld);
    else
        show_page(m_page);
}

void OpfHome::fill_recent()
{
    m_recent->Freeze();
    m_recent_list->Clear(true);
    MainFrame*                  frame = wxGetApp().mainframe;
    const std::vector<wxString> files = frame ? frame->recent_projects() : std::vector<wxString>();
    const size_t                count = files.size();
    for (size_t i = 0; i < count; ++i) {
        const wxString path = files[i];
        auto*          b    = new Button(m_recent, wxFileName(path).GetName());
        b->SetStyle(ButtonStyle::Regular, ButtonType::Expanded);
        b->SetToolTip(path);
        b->Bind(wxEVT_BUTTON, [i, path](wxCommandEvent&) {
            // After the click has finished: opening a project shows Prepare.
            wxGetApp().CallAfter([i, path] { if (MainFrame* f = wxGetApp().mainframe) f->open_recent_project(i, path); });
        });
        m_recent_list->Add(b, 0, wxEXPAND | wxBOTTOM, FromDIP(6));
    }
    if (count == 0) {
        auto* none = new wxStaticText(m_recent, wxID_ANY, _L("Projects you open show here."));
        none->SetBackgroundColour(m_recent->GetBackgroundColour());
        none->SetForegroundColour(wxGetApp().dark_mode() ? wxColour("#9A9A9F") : wxColour("#6B6B6B"));
        m_recent_list->Add(none, 0, wxTOP, FromDIP(4));
    }
    m_recent->Layout();
    m_recent->Thaw();
}

bool OpfHome::open_model(const wxString& url)
{
    const wxString lower = url.Lower();
    wxString       link;
    if (lower.StartsWith("orcaslicer://") || lower.StartsWith("bambustudio://") || lower.StartsWith("bambustudioopen://") ||
        lower.StartsWith("prusaslicer://") || lower.StartsWith("cura://"))
        link = url;
    else if ((lower.StartsWith("https://") || lower.StartsWith("http://")) && is_model_file(url))
        link = "orcaslicer://open?file=" + url;
    else
        return false;
    // Without the setup wizard no download folder may be set yet: the user's Downloads, as a browser would.
    AppConfig*                config = wxGetApp().app_config;
    boost::system::error_code ec;
    if (config->get("download_path").empty() || !boost::filesystem::is_directory(config->get("download_path"), ec)) {
        config->set("download_path", into_u8(wxStandardPaths::Get().GetUserDir(wxStandardPaths::Dir_Downloads)));
        config->save();
    }
    BOOST_LOG_TRIVIAL(info) << "OPF Home: opening a model from " << into_u8(url);
    const std::string target = into_u8(link);
    wxGetApp().CallAfter([target] {
        wxGetApp().start_download(target);
        if (MainFrame* f = wxGetApp().mainframe)
            f->select_tab(wxString(TAB_ID_PREPARE));
    });
    return true;
}

void OpfHome::on_navigating(wxWebViewEvent& evt)
{
    if (open_model(evt.GetURL()))
        evt.Veto();
}

void OpfHome::on_new_window(wxWebViewEvent& evt)
{
    // Links meant for a new window stay here, in the one view.
    if (!open_model(evt.GetURL()) && m_browser)
        WebView::LoadUrl(m_browser, evt.GetURL());
}

} // namespace GUI
} // namespace Slic3r
