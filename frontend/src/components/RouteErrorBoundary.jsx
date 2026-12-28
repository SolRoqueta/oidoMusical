import { Component } from "react";

// A page's code chunk can fail to load (flaky network, a deploy replacing old
// chunks) or the page can throw while rendering. Without this the whole app
// unmounts to a blank screen; reloading picks up the current build.
export default class RouteErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    console.error("Route failed to render:", error);
  }

  componentDidUpdate(prevProps) {
    if (this.state.failed && prevProps.pathname !== this.props.pathname) {
      this.setState({ failed: false });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="route-error" role="alert">
        <p>No se pudo mostrar esta pantalla. Revisá tu conexión y reintentá.</p>
        <button type="button" className="btn btn-record" onClick={() => window.location.reload()}>
          Reintentar
        </button>
      </div>
    );
  }
}
