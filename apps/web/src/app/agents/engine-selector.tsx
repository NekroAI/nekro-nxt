import { Chip, Segmented } from '../../ui-kit/index.js'
import styles from './agents.module.css'

export function EngineSelector({
  acp,
  onChange,
}: {
  readonly acp: boolean
  readonly onChange: (value: 'dsh' | 'acp') => void
}) {
  return (
    <Segmented
      label="运行引擎"
      value={acp ? 'acp' : 'dsh'}
      onChange={onChange}
      options={[
        { value: 'dsh', label: 'DSH' },
        {
          value: 'acp',
          label: (
            <>
              Antigravity
              <Chip tone="accent" className={styles.engineBeta}>
                Beta
              </Chip>
            </>
          ),
        },
      ]}
    />
  )
}
