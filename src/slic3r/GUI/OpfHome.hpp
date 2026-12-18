#ifndef slic3r_OpfHome_hpp_
#define slic3r_OpfHome_hpp_

#include <wx/panel.h>
#include <wx/string.h>

class wxBoxSizer;
class wxWrapSizer;
class wxSimplebook;
class wxWebView;
class wxWebViewEvent;
class Button;
class TextInput;
class ScalableButton;

namespace Slic3r {
namespace GUI {

// OPF: the Home tab (the house, first on the tab bar). On the left: Recently opened, MakerWorld and
// Printables. The two model sites are shown for real, with their own login, and share one search bar.
// A model a site hands to a slicer (Open in OrcaSlicer, Open in Bambu Studio, Open in PrusaSlicer) or a
// model file it links to opens in Prepare, as OrcaSlicer's own downloader does for those links.
class OpfHome : public wxPanel
{
public:
    explicit OpfHome(wxWindow* parent);
    ~OpfHome() override;

    bool Show(bool show = true) override;

private:
    enum class Page { Recent, MakerWorld, Printables };
    void show_page(Page page);
    void fill_recent();
    void search();
    void on_navigating(wxWebViewEvent& evt);
    void on_new_window(wxWebViewEvent& evt);
    // A link a model site gives a slicer, or a model file: downloaded and opened in Prepare. False otherwise.
    bool open_model(const wxString& url);

    Page            m_page{Page::Recent};
    Button*         m_menu_recent{nullptr};
    Button*         m_menu_makerworld{nullptr};
    Button*         m_menu_printables{nullptr};
    wxSimplebook*   m_book{nullptr};
    wxPanel*        m_recent{nullptr};
    wxWrapSizer*    m_recent_list{nullptr};
    wxPanel*        m_online{nullptr};
    TextInput*      m_search{nullptr};
    ScalableButton* m_back{nullptr};
    ScalableButton* m_forward{nullptr};
    ScalableButton* m_refresh{nullptr};
    wxWebView*      m_browser{nullptr};
};

} // namespace GUI
} // namespace Slic3r

#endif
